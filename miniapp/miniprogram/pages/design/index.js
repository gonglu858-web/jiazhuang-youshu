const store = require('../../utils/store');
const local = require('../../utils/design-local');
const cloud = require('../../utils/design-cloud');
const model = require('../../utils/design-model');
const { SPACES } = require('../../utils/seed');
const { time } = require('../../utils/date');

const choices = Object.entries(model.kinds).map(([kind, title]) => ({ kind, title }));
const formFor = entry => entry ? { name: entry.name, space: entry.space, kind: entry.kind, link: entry.link } :
  { name: '', space: '', kind: '', link: '' };
const spacesOf = value => value.split(/[、，,；;\n]/).map(part => part.trim()).filter(Boolean);
const optionsFor = value => SPACES.map(name => ({ name, selected: spacesOf(value).includes(name) }));
const editor = draft => ({ editing: !!draft, form: draft?.form || formFor(), items: draft?.items || [],
  spaces: optionsFor(draft?.form.space || '') });
const shownRevision = row => row ? { ...row, actorSuffix: row.actorUserId.slice(-8) } : null;
const blank = { actorUserId: '', projectName: '', canManage: false, rows: [], design: null, pending: null, canEndOld: false,
  selected: null, panoramaLink: '', notice: '', error: '' };
const versionOf = view => view.design?.version || 0;
const canEnd = (row, view) => cloud.mayDiscard(row) && view.canManage && view.actorUserId === row.expectedActor &&
  view.projectId === row.projectId && view.design?.id === row.designId && versionOf(view) > row.expectedVersion;

Page({
  data: { ...blank, ...editor(), choices, kinds: model.kinds, loading: true, busy: false },
  onLoad(options) {
    this.projectId = options.projectId;
    this.designId = options.id || null;
    this.cloudMode = options.mode === 'cloud';
    this.generation = 0;
  },
  onShow() { this.hidden = false; return this.refresh(); },
  onHide() { this.hidden = true; this.generation++; },
  async onUnload() {
    this.closed = true;
    this.onHide();
    await this.discardEditor();
    if (this.viewPath) await cloud.unlink(this.viewPath);
  },
  discardEditor() {
    const draft = this.draft;
    this.draft = null;
    return cloud.release(draft?.items || []);
  },
  getView(id) {
    if (!this.cloudMode) return local.view(store.read(), this.projectId, id);
    if (!cloud.entry(this.projectId)) throw new Error('设计资料入口未启用。');
    return cloud.call('getDesigns', this.projectId, { designId: id });
  },
  async refresh(endRequestId) {
    const { actorUserId, design, selected } = this.data;
    const own = ++this.generation;
    const current = () => !this.closed && !this.hidden && own === this.generation;
    this.setData({ ...blank, ...editor(), loading: true });
    try {
      let view = await this.getView(this.designId);
      if (!current()) return;
      let row = this.cloudMode ? cloud.read(this.projectId, view.actorUserId, this.designId) : null;
      let notice = '';
      if (row && (row.sent || endRequestId === row.requestId)) {
        const receipt = await cloud.receipt(row);
        if (!current()) return;
        if (receipt.found) {
          if (receipt.version !== row.expectedVersion + 1 || row.designId && receipt.designId !== row.designId) {
            throw new Error('原笔回执与资料版本不符。');
          }
          view = await this.getView(receipt.designId);
          if (!current()) return;
          if (view.actorUserId !== row.expectedActor || versionOf(view) < receipt.version) throw new Error('原笔资料仍待核对。');
          this.designId = receipt.designId;
          await cloud.forget(row);
          row = null;
          notice = '已按原编号核实保存结果。';
        } else if (endRequestId === row.requestId) {
          view = await this.getView(this.designId);
          if (!current()) return;
          if (!canEnd(row, view) || !await cloud.forget(row, true)) throw new Error('原笔、版本或当前岗位无法核实。');
          row = null;
          notice = '已结束过期草稿，可从当前版继续更新。';
        }
      }
      if (!current()) return;
      const draft = this.draft, binding = draft?.binding;
      const restore = binding && !row && view.canManage && binding.actor === view.actorUserId &&
        binding.projectId === view.projectId && binding.designId === (view.design?.id ?? null) && binding.version === versionOf(view);
      const cleanup = draft && !restore ? this.discardEditor() : null;
      const history = view.design?.history;
      const chosen = selected?.version && actorUserId === view.actorUserId && design?.id === view.design?.id &&
        design.version === view.design.version ? history.find(row => row.version === selected.version) : history?.at(-1);
      this.setData({ ...view, ...editor(this.draft), pending: row, canEndOld: canEnd(row, view),
        selected: shownRevision(chosen), loading: false, notice, error: this.draft?.error || '' });
      if (cleanup) await cleanup;
    } catch (error) {
      if (current()) this.setData({ ...blank, loading: false, error: error.message,
        notice: this.draft ? '本页保留原表单和附件，重新读取后核对。' : '' });
    }
  },
  async select(event) {
    if (this.data.loading || this.data.busy || !this.data.actorUserId) return;
    const id = event?.currentTarget.dataset.id || null;
    if (id && !this.data.rows.some(row => row.id === id)) return;
    await this.cancel();
    this.designId = id;
    return this.refresh();
  },
  selectVersion(event) {
    if (this.data.loading || this.data.busy) return;
    const selected = this.data.design?.history.find(row => row.version === Number(event.currentTarget.dataset.version));
    if (selected) this.setData({ selected: shownRevision(selected), panoramaLink: '', error: '' });
  },
  start(event) {
    const { canManage, actorUserId, busy, loading, pending, design } = this.data;
    if (!canManage || busy || loading || pending || this.draft) return;
    const kind = event?.currentTarget.dataset.kind;
    if (!design && !Object.hasOwn(model.kinds, kind)) return;
    const form = formFor(design?.history.at(-1));
    form.kind = design?.kind || kind;
    this.draft = { binding: { actor: actorUserId, projectId: this.projectId, designId: this.designId, version: versionOf(this.data) },
      form, items: [], error: '' };
    this.setData({ ...editor(this.draft), notice: '', error: '' });
  },
  input(event) {
    const field = event.currentTarget.dataset.field;
    if (this.data.busy || !this.data.editing || !['name', 'space', 'link'].includes(field)) return;
    const value = event.detail.value;
    this.draft.form = { ...this.draft.form, [field]: value };
    this.setData({ ...editor(this.draft) });
  },
  toggleSpace(event) {
    const name = event.currentTarget.dataset.name;
    if (this.data.busy || !this.data.editing || !SPACES.includes(name)) return;
    const parts = spacesOf(this.data.form.space);
    const space = (parts.includes(name) ? parts.filter(part => part !== name) : [...parts, name]).join('、');
    this.draft.form = { ...this.draft.form, space };
    this.setData({ ...editor(this.draft) });
  },
  async cancel() {
    if (this.data.pending || this.data.busy && this.choosing !== this.draft) return;
    const cleanup = this.discardEditor();
    this.setData({ ...editor(), error: '' });
    await cleanup;
  },
  async remove(event) {
    if (this.data.busy || !this.data.editing) return;
    const id = event.currentTarget.dataset.id, items = this.draft.items;
    this.draft.items = items.filter(item => item.id !== id);
    this.setData({ items: this.draft.items });
    await cloud.release(items.filter(item => item.id === id));
  },
  async choose(event) {
    const { canManage, loading, editing, busy } = this.data, draft = this.draft;
    if (this.closed || this.hidden || !canManage || loading || !editing || busy || !draft) return;
    // 系统选择器和页面重读可以任意先后返回。附件先归原编辑，重读通过后才回显。
    const { binding, form } = draft;
    this.choosing = draft;
    draft.error = '';
    this.setData({ busy: true, error: '' });
    try {
      let file;
      if (event.currentTarget.dataset.source === 'album' && form.kind !== 'drawing') {
        const result = await wx.chooseMedia({ count: 1, mediaType: ['image'], sourceType: ['album'] });
        const image = result?.tempFiles?.[0];
        if (!image) return;
        const data = new Uint8Array(wx.getFileSystemManager().readFileSync(image.tempFilePath));
        file = { path: image.tempFilePath, size: image.size,
          name: model.matchesHeader('封面.png', data) ? '相册图片.png' : '相册图片.jpg' };
      } else {
        const result = await wx.chooseMessageFile({ count: 1, type: 'file',
          extension: form.kind === 'drawing' ? ['pdf', 'dwg'] : ['jpg', 'jpeg', 'png'] });
        file = result?.tempFiles?.[0];
      }
      if (!file || this.draft !== draft) return;
      model.validateFiles(form.kind, [...draft.items, { id: 'candidate', format: model.format(file.name) }]);
      const item = await cloud.keep(file, binding);
      if (this.draft !== draft) await cloud.release([item]);
      else draft.items = [...draft.items, item];
    } catch (error) {
      if (!/cancel/i.test(error.errMsg || error.message || '')) draft.error = error.message || '未取得设计附件。';
    } finally {
      this.choosing = null;
      if (!this.closed) {
        const show = this.draft === draft && !this.hidden && !this.data.loading && this.data.editing;
        this.setData({ busy: false, ...(show ? { items: draft.items, error: draft.error } : {}) });
      }
    }
  },
  save() { return this.commit(false); },
  resume() { return this.commit(true); },
  endPending() {
    if (!this.data.busy && this.data.canEndOld && this.data.pending) return this.refresh(this.data.pending.requestId);
  },
  async commit(resume) {
    const { busy, loading, canManage, editing, actorUserId, design, items, form, pending } = this.data;
    if (this.hidden || busy || loading || !canManage || !actorUserId || (resume ? !pending : pending || !editing)) return;
    const designId = this.designId, version = design?.version || 0, own = this.generation;
    this.setData({ busy: true, error: '', notice: '' });
    try {
      let normalized;
      if (!resume) {
        normalized = model.normalize(form);
        model.validateFiles(normalized.kind, items);
      }
      if (this.cloudMode) {
        const row = resume ? cloud.read(this.projectId, actorUserId, designId) :
          cloud.freeze(this.projectId, actorUserId, designId, version, normalized, items);
        if (!row) throw new Error('找不到原笔。');
        if (version !== row.expectedVersion) throw new Error('当前版本已更新，请先核对原笔。');
        this.draft = null;
        this.setData({ ...editor(), pending: row });
        const result = await cloud.send(row, () => {
          if (own !== this.generation || this.closed || this.hidden || this.data.actorUserId !== actorUserId ||
              this.designId !== designId) throw new Error('页面或账号已变化，原笔保留。');
        });
        await cloud.forget(row);
        this.designId = result.designId;
      } else {
        const state = store.read();
        this.designId = local.save(state, this.projectId, actorUserId, designId, version, normalized, items, store.uid('design'), time());
        store.write(state);
        this.draft = null;
        this.setData(editor());
      }
      if (!this.closed && !this.hidden) {
        await this.refresh();
        if (!this.data.error) this.setData({ notice: '设计资料已保存。' });
      }
    } catch (error) {
      if (!this.closed && !this.hidden) {
        if (this.data.pending) await this.refresh();
        if (!this.data.notice) this.setData({ error: error.message });
      }
    } finally { if (!this.closed) this.setData({ busy: false }); }
  },
  async openFile(event) {
    const { id } = event.currentTarget.dataset;
    const { selected, design, actorUserId, busy, loading } = this.data;
    const file = selected?.files.find(item => item.id === id);
    if (!file || !actorUserId || busy || loading) return;
    const own = this.generation;
    const sameSelection = () => !this.closed && !this.hidden && actorUserId === this.data.actorUserId &&
      design.id === this.designId && selected.version === this.data.selected?.version;
    const checkPage = () => {
      if (!sameSelection() || own !== this.generation) throw new Error('所选设计版本已变化。');
    };
    this.setData({ busy: true, error: '', notice: '' });
    let temp;
    try {
      if (file.format === 'dwg' && typeof wx.shareFileMessage !== 'function') {
        throw new Error('当前微信版本无法转发 DWG，请更新微信后重试。');
      }
      if (this.viewPath) await cloud.unlink(this.viewPath);
      this.viewPath = '';
      let path;
      if (this.cloudMode) path = temp = await cloud.open(this.projectId, design.id, selected.version, file, checkPage);
      else {
        const item = local.readFile(store.read(), this.projectId, design.id, selected.version, id);
        path = item.path;
        if (file.format === 'dwg') {
          // 文件交付只使用本次临时副本，归档源件仍可回读。
          temp = wx.env.USER_DATA_PATH + '/renovation-design-cad-' + store.uid('view') + '.dwg';
          await new Promise((success, fail) => wx.getFileSystemManager().copyFile({ srcPath: path, destPath: temp, success, fail }));
          path = temp;
        }
      }
      checkPage();
      if (file.format === 'image') wx.previewImage({ current: path, urls: [path] });
      else if (file.format === 'pdf') await new Promise((success, fail) => wx.openDocument({ filePath: path, fileType: 'pdf', showMenu: false, success, fail }));
      else {
        await new Promise((success, fail) => wx.shareFileMessage({ filePath: path, fileName: file.name, success, fail }));
        if (sameSelection()) this.setData({ notice: '已转发 DWG 源文件，可在所选微信聊天中取件。' });
        return;
      }
      if (temp && this.closed) await cloud.unlink(temp);
      else this.viewPath = temp;
      temp = null;
    } catch (error) {
      if (sameSelection()) {
        if (file.format === 'dwg' && /cancel/i.test(error.errMsg || error.message || '')) this.setData({ notice: '已取消转发。' });
        else this.setData({ error: error.message || error.errMsg || '设计附件打开失败。' });
      }
    } finally {
      if (temp) await cloud.unlink(temp);
      if (!this.closed) this.setData({ busy: false });
    }
  },
  showPanorama() {
    if (this.data.loading || this.data.busy || this.data.selected?.kind !== 'panorama') return;
    this.setData({ panoramaLink: this.data.selected.link });
  },
  copyPanorama() {
    const { panoramaLink, selected, loading, busy } = this.data;
    if (!loading && !busy && panoramaLink && panoramaLink === selected?.link) wx.setClipboardData({ data: panoramaLink });
  }
});
