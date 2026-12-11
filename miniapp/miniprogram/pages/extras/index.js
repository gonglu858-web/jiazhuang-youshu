const store = require('../../utils/store');
const local = require('../../utils/extra-local');
const cloud = require('../../utils/extra-cloud');
const model = require('../../utils/extra-work');
const camera = require('../../utils/site-media');
const { day, time } = require('../../utils/date');

const fields = [
  ['name', '增项名称'], ['location', '施工位置'], ['reason', '增加原因'], ['content', '施工内容'],
  ['material', '材料费（元）'], ['labor', '人工费（元）'], ['delayDays', '工期影响（天）']
].map(([key, label]) => ({ key, label }));
const decisions = ['approve', 'accept', 'acceptCancel', 'acceptSettlement', 'submit', 'arrangeAgain'];
const fieldsFor = proposal => proposal ? {
  ...proposal, material: model.amount(proposal.price.material), labor: model.amount(proposal.price.labor),
  delayDays: String(proposal.delayDays)
} : { name: '', location: '', stage: '', trade: '', reason: '', content: '', material: '', labor: '', delayDays: '' };
const empty = () => ({ operation: '', form: fieldsFor(), note: '', items: [], workerId: '', workerName: '',
  startDate: day(), endDate: day(), actual: '', quantity: '' });
const editorFlags = operation => ({ showProposal: model.proposalOps.includes(operation),
  showMedia: model.proposalOps.includes(operation) || model.cameraOps.includes(operation), showNote: model.noteOps.includes(operation) });
const blank = { actorUserId: '', projectName: '', canList: false, canManage: false, canAdd: false, priceVisible: false, rows: [], grants: [],
  workers: [], extra: null, pending: null, endOld: false, reselect: false, legacyProposal: null, legacyTradeValue: '',
  legacyLocked: false, playing: '', notice: '' };
const proposalView = proposal => proposal?.price ? { ...proposal,
  materialText: model.amount(proposal.price.material), laborText: model.amount(proposal.price.labor),
  totalText: model.amount(proposal.price.total) } : proposal;
const workerLabel = id => typeof id === 'string' && id ? '成员 ' + id.slice(-6) : '';
const extraView = extra => extra && ({ ...extra, proposal: proposalView(extra.proposal),
  workerText: workerLabel(extra.assignment?.workerId),
  history: extra.history?.map(row => ({ ...row, proposal: proposalView(row.proposal),
    workerText: workerLabel(row.assignment?.workerId), previousWorkerText: workerLabel(row.previousWorkerId),
    ...(row.settlement ? { actualText: model.amount(row.settlement.actual) } : {}) })) || [],
  buttons: extra.actions.filter(op => (extra.proposal || model.operations[op][0] === '师傅'))
    .map(op => ({ op, label: model.labels[op] })) });
const versionOf = extra => extra?.version ?? extra?.expectedVersion ?? 0;
const ownManaged = (row, view) => view.canManage === true && view.actorUserId === row.expectedActor &&
  view.projectId === row.projectId && (view.extra?.id ?? null) === row.extraId;
const sameVersionDispatch = (row, view) => cloud.rejectedAssignee(row) && ownManaged(row, view) &&
  versionOf(view.extra) === row.expectedVersion && view.extra.actions.includes(row.input.operation);
function canEndPending(row, view) {
  if (cloud.needsLegacyTrade(row)) return cloud.canDiscardLegacyRevision(row) &&
    ownManaged(row, view) && versionOf(view.extra) > row.expectedVersion;
  if (!cloud.canEnd(row)) return false;
  if (cloud.rejectedAssignee(row)) return sameVersionDispatch(row, view) ||
    ownManaged(row, view) && versionOf(view.extra) > row.expectedVersion;
  return versionOf(view.extra) > row.expectedVersion;
}
const canCompleteLegacy = (row, view) => cloud.canSupplyTrade(row) && ownManaged(row, view) &&
  versionOf(view.extra) === row.expectedVersion &&
  (row.input.operation === 'add' ? row.extraId === null && view.canAdd : view.extra?.actions.includes('revise'));

Page({
  data: { ...empty(), ...blank, fields, stages: model.stages, trades: model.trades, labels: model.labels, statuses: model.statuses,
    loading: true, busy: false, error: '' },
  onLoad(options) {
    this.projectId = options.projectId;
    this.extraId = options.id || null;
    this.mode = options.mode === 'cloud';
    this.workerOnly = options.work === '1';
    this.generation = 0;
    this.setData({ workerOnly: this.workerOnly, tasksOnly: options.tasks === '1' });
  },
  onShow() { this.hidden = false; return this.refresh(); },
  onHide() {
    this.hidden = true;
    this.generation++;
    if (this.mode) {
      this.holdEditor();
      this.setData({ ...blank, ...empty(), loading: true, error: '' });
    } else this.setData({ playing: '' });
    if (this.openPath) { cloud.discardOpen(this.openPath); this.openPath = ''; }
  },
  onUnload() {
    this.onHide();
    this.closed = true;
    const held = this.held;
    this.held = null;
    return cloud.release([...this.data.items, ...(held?.editor.items || [])]);
  },
  holdEditor() {
    const { actorUserId, extra, operation, form, note, items, workerId, workerName, startDate, endDate, actual, quantity, pending } = this.data;
    if (actorUserId && operation && !pending) this.held = { actorUserId, projectId: this.projectId, extraId: this.extraId,
      version: extra?.version ?? extra?.expectedVersion ?? 0, editor: { operation, form, note, items, workerId, workerName, startDate, endDate, actual, quantity } };
  },
  async refresh(endRequestId) {
    const token = ++this.generation;
    this.holdEditor();
    this.setData({ ...blank, ...empty(), loading: true, error: '' });
    const current = () => !this.hidden && !this.closed && token === this.generation;
    const get = id => this.mode ? cloud.call('getExtraWork', this.projectId, { extraId: id, workerOnly: this.workerOnly }) :
      local.view(store.read(), this.projectId, id, this.workerOnly);
    try {
      if (this.mode && !cloud.entry(this.projectId)) throw new Error('增项项目入口未启用。');
      let view = await get(this.extraId);
      if (!current()) return;
      let row = this.mode ? cloud.read(this.projectId, view.actorUserId, this.extraId) : null;
      let notice = '';
      let reopenedDispatch = null;
      if (row?.sent || cloud.needsLegacyTrade(row) || row && endRequestId === row.requestId) {
        const found = await cloud.receipt(row);
        if (!current()) return;
        if (found.found) {
          if (found.version !== row.expectedVersion + 1 || row.extraId && row.extraId !== found.extraId) throw new Error('原笔回执与版本不符。');
          view = await get(found.extraId);
          if (!current()) return;
          if (view.actorUserId !== row.expectedActor) throw new Error('当前账号与原笔不符。');
          this.extraId = found.extraId;
          await cloud.forget(row);
          row = null;
          notice = '已按原编号核实保存结果。';
        } else if (endRequestId === row.requestId && cloud.canEnd(row)) {
          const dispatchRejected = cloud.rejectedAssignee(row);
          const expiredRevision = cloud.canDiscardLegacyRevision(row);
          if (dispatchRejected || expiredRevision) view = await get(row.extraId);
          if (!current()) return;
          if (view.actorUserId !== row.expectedActor) throw new Error('当前账号与原笔不符。');
          if (canEndPending(row, view)) {
            const reselect = sameVersionDispatch(row, view);
            const allowed = expiredRevision ? cloud.canDiscardLegacyRevision : cloud.canEnd;
            if (!await cloud.forget(row, allowed)) throw new Error('原笔已变化，请重新读取。');
            if (reselect) {
              const { operation: op, start, end, note: savedNote } = row.input;
              reopenedDispatch = { operation: op, note: savedNote, ...editorFlags(op),
                ...(op === 'assign' ? { startDate: start, endDate: end } : {}) };
            } else if (expiredRevision && view.extra.actions.includes('assign')) {
              reopenedDispatch = { operation: 'assign', ...editorFlags('assign') };
            }
            row = null;
            notice = reselect ? '已核对原派工未保存，可重新选择责任师傅。' : '已核对旧版操作未保存，请查看当前版本。';
            if (expiredRevision) notice = '已核对过期改版未提交，原报价已保留。';
          } else if (dispatchRejected || expiredRevision) {
            notice = expiredRevision ? '无法核实当前岗位或增项版本，原改版草稿继续保留。' :
              '当前岗位或增项版本已变化，原派工继续保留。';
          }
        }
      }
      if (!current()) return;
      const held = this.held;
      this.held = null;
      const version = versionOf(view.extra);
      const restore = held && !row && held.actorUserId === view.actorUserId && held.projectId === this.projectId &&
        held.extraId === this.extraId && held.version === version &&
        (view.extra ? view.extra.actions.includes(held.editor.operation) : view.canAdd && held.editor.operation === 'add');
      const rows = this.data.tasksOnly ? view.rows.filter(item => item.actions.some(op => decisions.includes(op))) : view.rows;
      const editor = restore ? { ...held.editor, ...editorFlags(held.editor.operation) } : editorFlags('');
      if (restore && model.dispatchOps.includes(editor.operation) && !view.workers.some(item => item.id === editor.workerId)) {
        Object.assign(editor, { workerId: '', workerName: '' });
      }
      this.setData({ ...view, ...editor, ...reopenedDispatch,
        rows: rows.map(extraView), extra: extraView(view.extra), pending: row,
        endOld: canEndPending(row, view), reselect: sameVersionDispatch(row, view),
        legacyProposal: canCompleteLegacy(row, view) ? row.input.form : null,
        legacyLocked: cloud.needsLegacyTrade(row), loading: false, notice });
      if (held && !restore) await cloud.release(held.editor.items);
    } catch (error) {
      if (current()) this.setData({ ...blank, loading: false, error: error.message,
        notice: this.held ? '本页暂存未提交内容，重新读取后核对。' : '' });
    }
  },
  async select(event) {
    if (this.data.loading || this.data.busy || !this.data.actorUserId) return;
    const id = event?.currentTarget.dataset.id || null;
    if (id && !this.data.rows.some(row => row.id === id)) return;
    await this.cancel();
    this.extraId = id;
    return this.refresh();
  },
  start(event) {
    const { op } = event.currentTarget.dataset;
    const { extra, busy, loading, pending, canAdd } = this.data;
    if (busy || loading || pending || !(extra ? extra.actions.includes(op) : canAdd && op === 'add')) return;
    const editor = { ...empty(), operation: op, ...editorFlags(op) };
    if (op === 'revise') editor.form = fieldsFor(extra.proposal);
    this.setData({ ...editor, error: '', notice: '' });
  },
  input(event) {
    if (this.data.busy || !this.data.operation) return;
    const key = event.currentTarget.dataset.key, value = event.detail.value;
    if (fields.some(item => item.key === key)) this.setData({ form: { ...this.data.form, [key]: value } });
    else if (['note', 'startDate', 'endDate', 'actual', 'quantity'].includes(key)) this.setData({ [key]: value });
  },
  stage(event) {
    const value = model.stages[Number(event.detail.value)];
    if (value && this.data.operation && !this.data.busy) this.setData({ form: { ...this.data.form, stage: value } });
  },
  trade(event) {
    const value = model.trades[Number(event.detail.value)];
    if (value && model.proposalOps.includes(this.data.operation) && !this.data.busy) {
      this.setData({ form: { ...this.data.form, trade: value } });
    }
  },
  worker(event) {
    const row = this.data.workers[Number(event.detail.value)];
    if (row && model.dispatchOps.includes(this.data.operation) && !this.data.busy) this.setData({ workerId: row.id, workerName: row.name });
  },
  cancel() {
    if (this.data.busy || this.data.pending) return;
    const items = this.data.items;
    this.setData({ ...empty(), error: '' });
    return cloud.release(items);
  },
  remove(event) {
    if (this.data.busy || this.data.pending) return;
    const id = event.currentTarget.dataset.id;
    const removed = this.data.items.filter(item => item.id === id);
    this.setData({ items: this.data.items.filter(item => item.id !== id) });
    return cloud.release(removed);
  },
  async capture(event) {
    const { actorUserId, extra, operation, items, busy, loading, pending } = this.data;
    if (!actorUserId || busy || loading || pending || items.length >= 10) return;
    const kind = event.currentTarget.dataset.kind;
    if (!(model.proposalOps.includes(operation) ? ['file', 'image'].includes(kind) :
        model.cameraOps.includes(operation) && ['image', 'video'].includes(kind))) return;
    const extraId = this.extraId, version = extra?.version ?? extra?.expectedVersion ?? 0;
    this.setData({ busy: true, error: '' });
    try {
      let raw;
      if (kind === 'file') {
        const selected = await wx.chooseMessageFile({ count: 1, type: 'file', extension: model.allowedExtensions });
        const file = selected?.tempFiles?.[0];
        if (!file) return;
        const { name, size, path } = file;
        if (typeof name !== 'string' || !/^[^\\/:*?"<>|]+\.(pdf|dwg|txt|docx?|xlsx?)$/i.test(name) || name.length > 120 ||
            !path || !Number.isSafeInteger(size) || size <= 0 || size > model.documentLimit) throw new Error('请选择 8 MiB 内的报价单、图纸或说明文件。');
        raw = { id: camera.uid(), name, path, bytes: size };
      } else {
        const [item] = await camera.capture(kind);
        if (!item) return;
        const out = await (kind === 'image' ? camera.processPhoto(item) : camera.processVideo(item));
        if (model.proposalOps.includes(operation) && out.bytes > model.documentLimit) throw new Error('报价依据照片须在 8 MiB 内。');
        raw = { id: item.id, name: item.capturedAt, path: out.path, declared: { mediaType: kind, source: 'camera',
          capturedAt: item.capturedAt, bytes: out.bytes, contentType: out.contentType, durationSeconds: out.durationSeconds || 0 } };
      }
      const item = await cloud.keep({ ...raw, kind, actor: actorUserId, projectId: this.projectId, extraId, version });
      if (this.closed || this.hidden || this.data.actorUserId !== actorUserId || this.data.operation !== operation ||
          this.extraId !== extraId || (this.data.extra?.version ?? this.data.extra?.expectedVersion ?? 0) !== version) await cloud.release([item]);
      else this.setData({ items: [...items, item] });
    } catch (error) {
      if (!this.closed && !/cancel/i.test(error.errMsg || error.message || '')) this.setData({ error: error.message || '未取得依据。' });
    } finally { if (!this.closed) this.setData({ busy: false }); }
  },
  save() { return this.commit(false); },
  continuePending() { return this.commit(true); },
  legacyTrade(event) {
    const value = model.trades[Number(event.detail.value)];
    if (this.data.legacyProposal && !this.data.busy && value) this.setData({ legacyTradeValue: value });
  },
  saveLegacyProposal() {
    if (this.data.legacyProposal && this.data.legacyTradeValue) return this.commit(true, this.data.legacyTradeValue);
  },
  checkLegacyReceipt() { if (!this.data.busy) return this.refresh(); },
  endPending() {
    if (!this.data.busy && this.data.endOld) return this.refresh(this.data.pending.requestId);
  },
  async commit(resume, trade) {
    const { loading, busy, actorUserId, extra, operation, form, items, note, workerId, startDate, endDate, quantity, actual } = this.data;
    if (this.hidden || loading || busy || !actorUserId || !resume && !operation) return;
    const extraId = this.extraId, version = extra?.version ?? extra?.expectedVersion ?? 0;
    const input = { operation, form, note, workerId, start: startDate, end: endDate, quantity, actual };
    this.setData({ busy: true, error: '', notice: '' });
    try {
      if (!resume) { model.payload(input); model.checkEvidence(operation, items); }
      if (this.mode) {
        let row = resume ? cloud.read(this.projectId, actorUserId, extraId) :
          cloud.freeze(this.projectId, actorUserId, extraId, version, input, items);
        if (!row) throw new Error('找不到本机原笔。');
        const generation = this.generation;
        const checkPage = () => {
          if (this.hidden || this.closed || generation !== this.generation ||
              this.data.actorUserId !== actorUserId || this.extraId !== extraId) throw new Error('页面或账号已变化，原笔保留。');
        };
        if (trade) {
          if (!cloud.canSupplyTrade(row)) throw new Error('原报价仍待核对保存结果。');
          const result = await cloud.receipt(row);
          checkPage();
          if (result.found) { await this.refresh(); return; }
          const view = await cloud.call('getExtraWork', this.projectId, { extraId, workerOnly: this.workerOnly });
          checkPage();
          if (!canCompleteLegacy(row, view)) throw new Error('本笔报价版本或当前管家资格已变化，原笔保留。');
          row = cloud.supplyTrade(row, trade);
        }
        this.setData({ ...empty(), pending: row, legacyProposal: null, legacyTradeValue: '' });
        const sent = await cloud.send(row, checkPage);
        await cloud.forget(row);
        this.extraId = this.workerOnly && !['apply', 'start'].includes(row.input.operation) ? null : sent.extraId;
      } else {
        const state = store.read();
        this.extraId = local.save(state, this.projectId, actorUserId, extraId, version, input, items, store.uid('extra'), time());
        store.write(state);
        this.setData(empty());
      }
      if (!this.hidden && !this.closed) {
        await this.refresh();
        if (!this.data.error) this.setData({ notice: '已保存本次增项操作。' });
      }
    } catch (error) {
      if (!this.hidden && !this.closed) {
        if (this.data.pending || !this.mode && error.code === 'EXTRA_ASSIGNEE_UNAVAILABLE') await this.refresh();
        if (!this.data.notice) this.setData({ error: error.message });
      }
    } finally { if (!this.closed) this.setData({ busy: false }); }
  },
  async setGrant(event) {
    if (this.closed || this.hidden) return;
    const token = this.generation;
    const { id, role } = event.currentTarget.dataset;
    const row = this.data.grants.find(item => item.id === id && item.role === role);
    if (!row || this.data.busy || this.data.loading) return;
    const input = { userId: id, role, allowed: !row.allowed,
      ...(this.mode ? { requestId: row.requestId, expectedRevision: row.revision } : {}) };
    this.setData({ busy: true });
    try {
      if (this.mode) await cloud.call('setExtraPriceAccess', this.projectId, input);
      else { const state = store.read(); local.grant(state, this.projectId, input); store.write(state); }
      if (!this.hidden && !this.closed && this.generation === token) await this.refresh();
    } catch (error) {
      if (!this.hidden && !this.closed && this.generation === token) {
        if (error.code === 'EXTRA_VERSION_CONFLICT' || error.code === 'NO_ACCESS') await this.refresh();
        else this.setData({ error: error.message });
      }
    }
    finally { if (!this.closed) this.setData({ busy: false }); }
  },
  async openEvidence(event) {
    if (this.data.loading || this.data.busy || this.workerOnly || !this.data.actorUserId) return;
    const { id, version } = event.currentTarget.dataset, extraId = this.extraId, token = ++this.generation;
    const current = () => !this.hidden && !this.closed && token === this.generation && extraId === this.extraId;
    if (this.openPath) { cloud.discardOpen(this.openPath); this.openPath = ''; }
    try {
      const file = this.mode ? await cloud.open(this.projectId, extraId, Number(version), id, current) :
        local.evidence(store.read(), this.projectId, extraId, Number(version), id);
      if (!current()) { if (file.temporary) cloud.discardOpen(file.path); return; }
      if (file.temporary) this.openPath = file.path;
      if (file.kind === 'image' || /\.jpg$/i.test(file.name || '')) wx.previewImage({ current: file.path, urls: [file.path] });
      else if (file.kind === 'video') this.setData({ playing: file.path });
      else await new Promise((success, fail) => wx.openDocument({ filePath: file.path, showMenu: false, success, fail }));
    } catch (error) { if (current()) this.setData({ error: error.message || error.errMsg || '当前设备无法打开此类文件。' }); }
  }
});
