const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../miniprogram/utils/store');
const { createSeed } = require('../miniprogram/utils/seed');
const { day, shift, time } = require('../miniprogram/utils/date');
const { persist } = require('../miniprogram/utils/media');
const copy = value => JSON.parse(JSON.stringify(value));
let memory;
let modal;
let stack;
let failWrite;
function setup(user = 'manager') {
  memory = createSeed(); memory.currentUserId = user; modal = null; stack = []; failWrite = false;
  global.wx = {
    getStorageSync: () => copy(memory),
    setStorageSync: (_key, value) => { if (failWrite) throw new Error('模拟存储空间不足'); memory = copy(value); },
    showToast: () => {}, showModal: options => { modal = options; }, navigateBack: () => {}, navigateTo: () => {},
    getAccountInfoSync: () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'develop' } }),
    env: { USER_DATA_PATH: 'test-user-data' }
  };
  global.getCurrentPages = () => stack;
}
function page(name, options = {}) {
  let definition;
  global.Page = value => { definition = value; };
  const entry = ['materials', 'extras', 'design', 'warranty', 'record-correction'].includes(name) ? 'index' : name;
  const file = require.resolve(`../miniprogram/pages/${name}/${entry}.js`);
  delete require.cache[file]; require(file);
  const instance = { ...definition, route: `pages/${name}/${entry}`, data: copy(definition.data), setData(values) {
    for (const [path, value] of Object.entries(values)) {
      const parts = path.split('.'); let target = this.data;
      while (parts.length > 1) target = target[parts.shift()];
      target[parts[0]] = value;
    }
  } };
  if (instance.onLoad) instance.onLoad(options);
  if (instance.onShow) instance.onShow();
  return instance;
}
const event = (value, dataset = {}) => ({ detail: { value }, currentTarget: { dataset } });
function stageCamera() {
  let selected = 0;
  const marks = [], copies = [];
  wx.chooseMedia = async options => {
    assert.deepEqual(options.sourceType, ['camera']);
    assert.equal(options.maxDuration, 60);
    return { tempFiles: [{ tempFilePath: 'camera/' + ++selected, size: 1000, duration: 15 }] };
  };
  wx.compressImage = async ({ src }) => ({ tempFilePath: src + '.jpg' });
  wx.getImageInfo = async () => ({ width: 100, height: 80 });
  wx.createOffscreenCanvas = () => ({
    getContext: () => ({ drawImage() {}, fillRect() {}, fillText(text) { marks.push(text); } }),
    createImage: () => ({ set src(value) { this.onload(); } })
  });
  wx.canvasToTempFilePath = async () => ({ tempFilePath: 'watermarked/' + selected });
  wx.compressVideo = async ({ src }) => ({ tempFilePath: src + '.mp4' });
  wx.getVideoInfo = async () => ({ duration: 15 });
  wx.getFileSystemManager = () => ({
    getFileInfo: options => options.success({ size: 800 }),
    copyFile: options => { copies.push(options.srcPath); options.success(); }
  });
  return { marks, copies };
}
const stagePage = () => page('stage-acceptance', { projectId: 'demo-a' });
const act = (p, action) => p.submit(event('', { action }));
async function shoot(p, count, type = 'image') {
  for (let i = 0; i < count; i++) await p.capture(event('', { type }));
}
const allChecks = ['0','1','2','3','4'];

test('现场记录影像更正：本机示例沿项目入口更正照片并保留已更正原件', async t => {
  setup('electric');
  const camera = stageCamera();
  const paths = [];
  const routes = [];
  wx.previewImage = ({ current }) => paths.push(current);
  wx.navigateTo = ({ url }) => routes.push(new URL(url, 'https://synthetic.invalid'));
  const original = copy(memory.records.find(item => item.id === 'seed-record'));
  const open = user => {
    store.switchAccount(user);
    const project = page('project', { id: original.projectId });
    project.setTab(event('', { tab: 'records' }));
    project.openSiteCorrection(event('', { record: original.id }));
    assert.equal(routes.at(-1).pathname, '/pages/record-correction/index');
    return page('record-correction', Object.fromEntries(routes.at(-1).searchParams));
  };
  const worker = open('electric');
  worker.chooseOriginal(event('', { id: original.media[1].id }));
  worker.editReason(event('本机合成：第二张补拍'));
  await worker.captureReplacement();
  assert.equal(worker.data.replacement.source, 'camera');
  await worker.submit();
  assert.equal(worker.data.error, '');
  assert.deepEqual(memory.records[0].media, original.media);
  assert.equal(open('owner').data.view.pending, null);
  const manager = open('manager');
  assert.equal(manager.data.view.pending.reason, '本机合成：第二张补拍');
  await manager.confirm();
  assert.equal(manager.data.error, '');
  const result = open('owner');
  assert.equal(result.data.view.mediaVersion, 1);
  const row = result.data.view.history[0], [a, bPrime, c] = result.data.view.record.media;
  assert.deepEqual([a.id, row.previous.id, c.id], original.media.map(item => item.id));
  assert.equal(row.submitted.userId, 'electric');
  assert.equal(row.confirmed.userId, 'manager');
  assert.equal(row.previous.source, 'simulated');
  assert.notEqual(row.previous.id, bPrime.id);
  assert.equal(camera.marks[0].startsWith('拍摄时间 '), true);
  assert.equal(camera.copies.length, 1);
  await result.previewMedia(event('', { scope: 'current', id: bPrime.id }));
  assert.deepEqual(paths, [bPrime.path]);
  await result.previewMedia(event('', { scope: 'history', id: row.id }));
  assert.match(result.data.preview.label, /模拟时间/);
  assert.deepEqual(memory.records[0].scheduleSnapshot, original.scheduleSnapshot);
  assert.equal(memory.records[0].createdAt, original.createdAt);
  assert.equal(memory.records[0].requestId, original.requestId);
  t.diagnostic(JSON.stringify({ project: original.projectId, record: original.id, correction: row.id,
    historical: row.previous.id, current: [a.id, bPrime.id, c.id], version: 1, history: 1 }));
});

test('管家巡检影像更正：本机项目入口同一管家两步并由业主回看', async t => {
  setup('manager');
  const camera = stageCamera(), nav = [], photos = [];
  wx.navigateTo = ({ url }) => nav.push(new URL(url, 'https://synthetic.invalid'));
  wx.previewImage = ({ current }) => photos.push(current);
  const daily = copy(memory.records.find(item => item.id === 'seed-record'));
  memory.records = [daily]; // 升级前已保存的本机示例。
  const orig = store.read().records.find(item => item.id === 'seed-inspection');
  assert.equal(memory.records.length, 1, '读取旧示例不重置、不写盘');
  const read = () => memory.records.find(item => item.id === orig.id);
  const open = (actor, review = false) => {
    store.switchAccount(actor);
    const project = page('project', { id: orig.projectId });
    project.setTab(event('', { tab: 'records' }));
    if (review) project.toggleSiteCorrectionQueue();
    const row = project.data.records.find(item => item.id === orig.id);
    assert.ok(row);
    if (review) assert.ok(row.pendingInspectionCorrectionId);
    project.openSiteCorrection(event('', { record: orig.id, ...(review ? { review: row.pendingInspectionCorrectionId } : {}) }));
    assert.equal(nav.at(-1).pathname, '/pages/record-correction/index');
    return page('record-correction', Object.fromEntries(nav.at(-1).searchParams));
  };
  const manager = open('manager');
  manager.chooseOriginal(event('', { id: orig.media[1].id }));
  manager.editReason(event('补拍巡检第二张。'));
  await manager.captureReplacement();
  await manager.submit();
  assert.equal(manager.data.view.canConfirm, false);
  await manager.confirm();
  assert.equal(read().mediaVersion, undefined);
  assert.deepEqual(read().media, orig.media);
  const owner = open('owner');
  assert.equal(owner.data.view.pending, null);
  const review = open('manager', true);
  assert.equal(review.data.view.canConfirm, true);
  await review.previewMedia(event('', { scope: 'pendingOld' }));
  assert.match(review.data.preview.label, /模拟时间/);
  await review.previewMedia(event('', { scope: 'pendingNew' }));
  await review.confirm();
  await review.confirm();
  const result = open('owner'), applied = read().corrections[0];
  assert.equal(result.data.view.mediaVersion, 1);
  assert.equal(read().corrections.length, 1);
  assert.deepEqual([applied.submitted.userId, applied.confirmed.userId, applied.submitted.role, applied.confirmed.role],
    ['manager', 'manager', '管家', '管家']);
  assert.notEqual(applied.receipts.submit.requestId, applied.receipts.confirm.requestId);
  assert.deepEqual([applied.receipts.submit.mediaVersion, applied.receipts.confirm.mediaVersion], [0, 1]);
  assert.deepEqual(read().media.map(row => row.id), [orig.media[0].id, applied.replacement.id, orig.media[2].id]);
  await result.previewMedia(event('', { scope: 'current', id: applied.replacement.id }));
  await result.previewMedia(event('', { scope: 'history', id: applied.id }));
  assert.match(result.data.preview.label, /模拟时间/);
  assert.deepEqual(photos, [applied.replacement.path, applied.replacement.path]);
  assert.equal(camera.marks[0].startsWith('拍摄时间 '), true);
  assert.equal(camera.copies.length, 1);
  for (const [key, value] of Object.entries(orig)) if (key !== 'media') assert.deepEqual(read()[key], value);
  assert.deepEqual(memory.records.filter(item => item.kind === 'worker'), [daily]);
  t.diagnostic(JSON.stringify({ record: orig.id, a: orig.media[0].id, b: orig.media[1].id, c: orig.media[2].id,
    replacement: applied.replacement.id, receipts: applied.receipts }));
});

test('管家巡检影像更正 R1：本机保存失败后原表单重试只留一份归档照片', async t => {
  setup('manager');
  stageCamera();
  const files = new Map([['other-draft.jpg', 'other']]), copies = [], removed = [], previewed = [];
  const fs = wx.getFileSystemManager();
  wx.getFileSystemManager = () => ({ ...fs,
    copyFile: ({ srcPath, destPath, success }) => {
      copies.push([srcPath, destPath]);
      files.set(destPath, srcPath);
      success();
    },
    unlink: ({ filePath, success }) => { removed.push(filePath); files.delete(filePath); success?.(); }
  });
  wx.previewImage = ({ current }) => previewed.push(current);
  const record = () => memory.records.find(row => row.id === 'seed-inspection');
  record().media[1] = { ...record().media[1], path: 'original-b.jpg', source: 'camera' };
  files.set('original-b.jpg', 'B');
  const opts = { projectId: 'demo-a', recordId: 'seed-inspection', recordKind: 'inspection' };
  const manager = page('record-correction', opts);
  manager.chooseOriginal(event('', { id: record().media[1].id }));
  manager.editReason(event('重复使用原表单。'));
  await manager.captureReplacement();
  const originalPath = manager.data.replacement.path;
  failWrite = true;
  await manager.submit();
  failWrite = false;
  assert.match(manager.data.error, /空间不足/);
  assert.equal(manager.data.reason, '重复使用原表单。');
  assert.equal(record().corrections, undefined);
  const afterFailure = copies.filter(([, dest]) => files.has(dest)).length;
  await manager.submit();
  const [correction] = record().corrections;
  assert.equal(record().corrections.length, 1);
  assert.equal(copies.filter(([, dest]) => files.has(dest)).length, 1);
  assert.deepEqual(copies.map(([src]) => src), [originalPath, originalPath]);
  assert.deepEqual(removed, [copies[0][1]]);
  manager.onUnload();
  const review = page('record-correction', { ...opts, reviewCorrectionId: correction.id });
  assert.equal(review.data.view.canConfirm, true);
  await review.confirm();
  review.onUnload();
  store.switchAccount('owner');
  const owner = page('record-correction', opts);
  await owner.previewMedia(event('', { scope: 'current', id: correction.replacement.id }));
  await owner.previewMedia(event('', { scope: 'history', id: correction.id }));
  assert.deepEqual(previewed, [correction.replacement.path, 'original-b.jpg']);
  assert.deepEqual([...files.keys()].sort(), ['other-draft.jpg', 'original-b.jpg', correction.replacement.path].sort());
  t.diagnostic(JSON.stringify({ afterFailure, copyAttempts: copies.length, removed, archived: correction.replacement.path }));
});

test('管家巡检影像更正 R1：本机失败离页及复制迟到只回收本笔副本', async () => {
  setup('manager');
  stageCamera();
  const record = () => memory.records.find(row => row.id === 'seed-inspection');
  const fs = wx.getFileSystemManager();
  const files = new Set(['other-draft.jpg', 'original-b.jpg']), removed = [];
  let deferred;
  wx.getFileSystemManager = () => ({ ...fs,
    copyFile: ({ destPath, success }) => {
      files.add(destPath);
      deferred = { destPath, success };
    },
    unlink: ({ filePath }) => { removed.push(filePath); files.delete(filePath); }
  });
  const opts = { projectId: 'demo-a', recordId: 'seed-inspection', recordKind: 'inspection' };
  for (const leaving of [false, true]) {
    const manager = page('record-correction', opts);
    manager.chooseOriginal(event('', { id: record().media[1].id }));
    manager.editReason(event('本机失败离页。'));
    await manager.captureReplacement();
    failWrite = !leaving;
    const saving = manager.submit();
    if (leaving) manager.onUnload();
    deferred.success();
    await saving;
    if (!leaving) {
      assert.match(manager.data.error, /空间不足/);
      manager.onUnload();
    }
    failWrite = false;
    assert.equal(record().corrections, undefined);
    assert.equal(removed.at(-1), deferred.destPath);
    assert.deepEqual([...files], ['other-draft.jpg', 'original-b.jpg']);
  }
  assert.equal(removed.length, 2);
});

test('本机设计资料：项目入口按岗位接续，三版原件与归档可查', async () => {
  setup('designer');
  const bytes = new Map(), opened = [], shared = [], handoffs = [], routes = [];
  let outcome = 'success', legacyCopies = 0;
  wx.navigateTo = ({ url }) => routes.push(new URL(url, 'https://synthetic.invalid'));
  wx.getFileSystemManager = () => ({
    readFileSync: file => Uint8Array.from(bytes.get(file)).buffer,
    copyFile: ({ srcPath, destPath, success }) => { bytes.set(destPath, bytes.get(srcPath)); success(); },
    unlink: ({ filePath, success }) => { bytes.delete(filePath); success(); }
  });
  wx.openDocument = ({ filePath, success }) => { opened.push(bytes.get(filePath)); success(); };
  wx.saveFile = ({ tempFilePath, success }) => {
    const savedFilePath = 'synthetic-persistent/' + ++legacyCopies;
    bytes.set(savedFilePath, bytes.get(tempFilePath));
    success({ savedFilePath });
  };
  wx.shareFileMessage = ({ filePath, fileName, success, fail }) => {
    handoffs.push(filePath);
    if (outcome === 'success') {
      shared.push([fileName, Buffer.from(bytes.get(filePath))]);
      opened.push(bytes.get(filePath));
      success();
    } else fail({ errMsg: 'shareFileMessage:fail ' + outcome });
  };
  wx.previewImage = ({ current }) => opened.push(bytes.get(current));
  const projectId = 'demo-a';
  const open = async (actor, id) => {
    store.switchAccount(actor);
    const project = page('project', { id: projectId });
    project.openDesigns();
    const route = routes.at(-1);
    assert.equal(route.pathname, '/pages/design/index');
    const design = page('design', Object.fromEntries(route.searchParams));
    await design.refresh();
    if (id) await design.select(event('', { id }));
    assert.equal(design.data.error, '');
    return design;
  };
  const set = (p, field, value) => p.input(event(value, { field }));
  const add = async (p, name, content, source = 'file') => {
    const path = 'synthetic/' + name, data = Buffer.from(content);
    bytes.set(path, data);
    wx.chooseMessageFile = async () => ({ tempFiles: [{ path, name, size: data.length }] });
    wx.chooseMedia = async () => ({ tempFiles: [{ tempFilePath: path, size: data.length }] });
    await p.choose(event('', { source }));
    assert.equal(p.data.error, '');
  };
  const edit = (p, kind, name) => {
    p.start(event('', { kind }));
    set(p, 'name', name);
    set(p, 'space', '玄关');
    assert.equal(p.data.spaces.length, 13);
    for (const room of ['客卫', '厨房', '客卫']) p.toggleSpace(event('', { name: room }));
    assert.equal(p.data.form.space, '玄关、厨房');
  };
  const save = async (p, version) => {
    await p.save();
    assert.equal(p.data.error, '');
    assert.equal(p.data.design.version, version);
    return p.data.design.id;
  };
  const designer = await open('designer');
  edit(designer, 'drawing', '本机合成图纸');
  await add(designer, '初版.pdf', '%PDF-1.4 合成一版');
  const id = await save(designer, 1);
  const lead = await open('lead', id);
  edit(lead, 'drawing', '本机合成图纸');
  await add(lead, '第二版.dwg', 'AC1027 合成二版');
  await save(lead, 2);
  edit(lead, 'drawing', '本机合成图纸');
  await add(lead, '第三版.pdf', '%PDF-1.4 合成三版 PDF');
  await add(lead, '第三版.dwg', 'AC1027 合成三版 DWG');
  await save(lead, 3);
  const render = await open('designer');
  edit(render, 'render', '本机效果图');
  const image = Buffer.from([255, 216, 255, 10]);
  await add(render, '相册图.jpg', image, 'album');
  const renderId = await save(render, 1);
  const panorama = await open('lead');
  edit(panorama, 'panorama', '本机全景');
  set(panorama, 'link', 'https://local-panorama.invalid/room');
  await add(panorama, '封面.jpg', image);
  const panoramaId = await save(panorama, 1);
  const photos = await open('family', renderId);
  await photos.openFile(event('', { id: photos.data.selected.files[0].id }));
  assert.deepEqual(opened.pop(), image);
  const tour = await open('manager', panoramaId);
  tour.showPanorama();
  assert.equal(tour.data.panoramaLink, 'https://local-panorama.invalid/room');
  assert.equal(tour.data.canManage, false);
  const state = store.read();
  state.projects.find(project => project.id === projectId).status = 'completed';
  store.write(state);
  const archived = await open('lead', id);
  assert.equal(archived.data.canManage, false);
  for (const user of ['electric', 'owner']) {
    const read = await open(user, id);
    assert.equal(read.data.canManage, false);
    for (const [version, contents] of [[1, ['%PDF-1.4 合成一版']], [2, ['AC1027 合成二版']],
      [3, ['%PDF-1.4 合成三版 PDF', 'AC1027 合成三版 DWG']]]) {
      read.selectVersion(event('', { version }));
      assert.equal(read.data.selected.files.length, contents.length);
      for (const [i, file] of read.data.selected.files.entries()) {
        await read.openFile(event('', { id: file.id }));
        assert.equal(read.data.error, '');
        assert.equal(opened.pop().toString(), contents[i]);
        if (file.format === 'dwg') {
          assert.deepEqual(shared.at(-1), [file.name, Buffer.from(contents[i])]);
          assert.match(read.data.notice, /所选微信聊天/);
        }
      }
    }
  }
  const reader = await open('electric', id);
  const oldId = reader.data.design.history[1].files[0].id;
  const takeOld = () => reader.openFile(event('', { id: oldId }));
  const before = shared.length;
  await takeOld();
  assert.equal(shared.length, before, '选中 V3 时，V2 附件编号无交付入口');
  reader.selectVersion(event('', { version: 2 }));
  for (const result of ['cancel', 'synthetic failure', 'success', 'success']) {
    outcome = result;
    await takeOld();
    if (result === 'cancel') assert.match(reader.data.notice, /已取消/);
    if (result === 'synthetic failure') assert.match(reader.data.error, /synthetic failure/);
  }
  const oldBytes = Buffer.from('AC1027 合成二版');
  assert.deepEqual(shared.slice(before), [['第二版.dwg', oldBytes], ['第二版.dwg', oldBytes]]);
  assert.equal(legacyCopies, 0);
  assert.ok(handoffs.every(path => !bytes.has(path)));
  const original = memory.designs.find(row => row.id === id).history[1].files[0].path;
  assert.deepEqual(bytes.get(original), oldBytes);
  assert.deepEqual(memory.designAudits.filter(row => row.id === id).map(row => [row.version, row.actorUserId, row.role]),
    [[1, 'designer', '设计师'], [2, 'lead', '负责人'], [3, 'lead', '负责人']]);
  assert.equal(memory.designAudits.length, 5);
  const exited = await open('designer', id);
  const after = store.read();
  after.members.find(row => row.projectId === projectId && row.userId === 'designer').status = 'exited';
  store.write(after);
  await exited.onShow();
  assert.match(exited.data.error, /无法访问/);
  assert.equal(exited.data.design, null);
});

async function prepareLocalCompletion(manager) {
  manager.inputNote(event('全屋检查完成'));
  for (const [key, value] of Object.entries({ items: '钥匙：3', date: '2026-12-01', people: '示例管家、示例主业主' })) {
    manager.inputHandover(event(value, { key }));
  }
  manager.check(event(manager.data.checks.map((_, i) => String(i))));
  await shoot(manager, 3);
}

test('本机增项关键路径：项目登记、首页待办、师傅施工安排和三方验收', async t => {
  setup('manager');
  stageCamera();
  const routes = [], opened = [], pre = [];
  wx.navigateTo = args => routes.push(new URL(args.url, 'https://synthetic.local'));
  wx.chooseMessageFile = async () => ({ tempFiles: [{ path: '合成报价.pdf', name: '合成报价.pdf', size: 2000 }] });
  wx.openDocument = args => { opened.push(args.filePath); args.success(); };
  wx.previewImage = args => pre.push(args.current);
  const projectId = 'demo-a';
  const projectPage = page('project', { id: projectId });
  const openFromRoute = async () => {
    const route = routes.at(-1);
    assert.equal(route.pathname, '/pages/extras/index');
    const p = page('extras', Object.fromEntries(route.searchParams));
    await p.refresh();
    assert.equal(p.data.error, '');
    return p;
  };
  const extra = (p, op) => p.start(event('', { op }));
  const note = (p, value) => p.input(event(value, { key: 'note' }));
  const photo = async p => {
    for (let i = 0; i < 3; i++) await p.capture(event('', { kind: 'image' }));
  };
  const saved = async p => { await p.save(); assert.equal(p.data.error, ''); };
  const standard = copy(memory.schedules);
  const originalStatus = memory.projects.find(item => item.id === projectId).status;
  assert.equal(projectPage.data.canListExtras, true);
  projectPage.openExtras();
  const manager = await openFromRoute();
  extra(manager, 'add');
  for (const [key, value] of Object.entries({ name: '本机加装插座', location: '书房', reason: '增加设备', content: '加装并测试',
    material: '20', labor: '30', delayDays: '0' })) manager.input(event(value, { key }));
  manager.stage(event('2'));
  manager.trade(event(manager.data.trades.indexOf('水电')));
  await manager.capture(event('', { kind: 'file' }));
  await saved(manager);
  const id = manager.data.extra.id;
  store.switchAccount('owner');
  const home = page('index');
  assert.equal(home.data.extraTasks.find(row => row.id === id).projectId, projectId);
  home.openExtraTasks(event('', { id, projectId }));
  const owner = await openFromRoute();
  await owner.openEvidence(event('', { id: owner.data.extra.history[0].evidence[0].id, version: 1 }));
  assert.equal(opened.length, 1);
  extra(owner, 'approve');
  await saved(owner);
  store.switchAccount('manager');
  await manager.refresh();
  extra(manager, 'assign');
  const who = manager.data.workers.findIndex(row => row.id === 'electric');
  manager.worker(event(who));
  await saved(manager);
  store.switchAccount('helper');
  const other = page('project', { id: projectId });
  assert.equal(other.data.schedules.some(row => row.id === id), false);
  assert.equal(other.data.canListExtras, false);
  store.switchAccount('electric');
  const work = page('project', { id: projectId });
  assert.ok(work.data.schedules.some(row => row.id === 'electric-plan'));
  assert.equal(work.data.schedules.filter(row => row.extraWork).length, 1);
  work.editPlan(event('', { id }));
  const worker = await openFromRoute();
  assert.equal(worker.data.extra.proposal, undefined);
  extra(worker, 'apply');
  note(worker, '完成本机示例增项');
  await photo(worker);
  await saved(worker);
  store.switchAccount('manager');
  await manager.refresh();
  extra(manager, 'submit');
  note(manager, '本机独立检查完成');
  await photo(manager);
  await saved(manager);
  store.switchAccount('owner');
  await owner.refresh();
  for (const row of owner.data.extra.history.filter(item => ['apply', 'submit'].includes(item.operation))) {
    for (const item of row.evidence) await owner.openEvidence(event('', { id: item.id, version: row.version }));
  }
  assert.equal(pre.length, 6);
  extra(owner, 'accept');
  await saved(owner);
  assert.equal(owner.data.extra.status, 'completed');
  assert.deepEqual([owner.data.extra.version, owner.data.extra.history.length, memory.extraWorkAudit.length], [6, 6, 6]);
  assert.deepEqual(memory.schedules, standard);
  assert.equal(memory.projects.find(item => item.id === projectId).status, originalStatus);
  t.diagnostic(JSON.stringify({ version: 6, audit: 6, photos: 6, quote: 1 }));
});

test('本机增项派工 R1：工种复核、原页重选及开工后改派', async t => {
  setup('manager');
  stageCamera();
  const model = require('../miniprogram/utils/extra-work');
  const local = require('../miniprogram/utils/extra-local');
  const projectId = 'demo-a', id = 'synthetic-local-extra', today = day();
  const routes = [];
  wx.navigateTo = args => routes.push(new URL(args.url, 'https://synthetic.local'));
  const helper = memory.members.find(row => row.projectId === projectId && row.userId === 'helper');
  helper.trades = ['水电', '木工'];
  const form = { name: '插座', location: '书房', stage: '木工施工', trade: '水电', reason: '合成测试',
    content: '增加双联插座', material: '20', labor: '30', delayDays: '0' };
  const quote = model.advance(null, model.payload({ operation: 'add', form }), [{ id: 'synthetic-quote', kind: 'file' }],
    { id: 'manager', name: '原管家' }, time());
  memory.extraWork = [{ ...model.advance(quote, { operation: 'approve', note: '' }, [], { id: 'owner', name: '主业主' }, time()),
    id, projectId }];
  const raw = () => memory.extraWork.find(row => row.id === id);
  assert.throws(() => local.save(copy(memory), projectId, 'manager', id, 2,
    { operation: 'assign', workerId: 'mason', start: today, end: today }, [], id, time()), { code: 'EXTRA_ASSIGNEE_UNAVAILABLE' });
  const project = page('project', { id: projectId });
  project.openExtras();
  assert.equal(routes.at(-1).pathname, '/pages/extras/index');
  const manager = page('extras', Object.fromEntries(routes.at(-1).searchParams));
  await manager.refresh();
  await manager.select(event('', { id }));
  const setWorker = user => manager.worker(event(manager.data.workers.findIndex(row => row.id === user)));
  const start = (p, op) => p.start(event('', { op }));
  assert.deepEqual(manager.data.workers.map(row => row.id).sort(), ['electric', 'helper']);
  start(manager, 'assign');
  setWorker('electric');
  memory.members.find(row => row.projectId === projectId && row.userId === 'electric').status = 'left';
  await manager.save();
  assert.match(manager.data.error, /不可接单/);
  assert.equal(manager.data.workerId, '');
  assert.equal(manager.data.operation, 'assign');
  assert.equal(raw().version, 2);
  assert.deepEqual(manager.data.workers.map(row => row.id), ['helper']);
  setWorker('helper');
  await manager.save();
  assert.equal(manager.data.error, '');
  assert.equal(raw().assignment.workerId, 'helper');
  memory.members.find(row => row.projectId === projectId && row.userId === 'electric').status = 'active';
  store.switchAccount('helper');
  const work = page('project', { id: projectId });
  assert.ok(work.data.schedules.some(row => row.extraWork && row.id === id));
  work.editPlan(event('', { id }));
  const outgoing = page('extras', Object.fromEntries(routes.at(-1).searchParams));
  await outgoing.refresh();
  start(outgoing, 'start');
  await outgoing.save();
  assert.equal(raw().status, 'working');
  store.switchAccount('manager');
  await manager.refresh();
  start(manager, 'reassign');
  assert.deepEqual(manager.data.workers.map(row => row.id), ['electric']);
  setWorker('electric');
  manager.input(event('接手继续安装', { key: 'note' }));
  await manager.save();
  assert.equal(manager.data.error, '');
  assert.deepEqual([raw().status, raw().assignment.workerId, raw().version, raw().history.length], ['working', 'electric', 5, 5]);
  assert.deepEqual(raw().proposal, quote.proposal);
  assert.deepEqual(memory.extraWorkAudit.map(row => row.operation), ['assign', 'start', 'reassign']);
  assert.equal(raw().history[4].previousWorkerId, 'helper');
  store.switchAccount('helper');
  assert.equal(page('project', { id: projectId }).data.schedules.some(row => row.extraWork && row.id === id), false);
  store.switchAccount('electric');
  const incoming = page('project', { id: projectId });
  incoming.editPlan(event('', { id }));
  const next = page('extras', Object.fromEntries(routes.at(-1).searchParams));
  await next.refresh();
  assert.ok(next.data.extra.actions.includes('apply'));
  t.diagnostic(JSON.stringify({ afterRetry: 3, afterHandover: 5, finalHistory: 5, newAudit: 3, worker: raw().assignment.workerId }));
});

test('本机材料 R1：缺证旧确认可补拍，历史影像保留并等待重新确认', async () => {
  setup('manager');
  stageCamera();
  const system = wx.getFileSystemManager;
  const removed = [];
  wx.getFileSystemManager = () => ({ ...system(),
    unlink: ({ filePath, success }) => { removed.push(filePath); success(); } });
  const projectId = 'demo-completion';
  const open = async batchId => {
    const p = page('materials', { projectId, ...(batchId ? { batchId } : {}) });
    await p.refresh();
    assert.equal(p.data.error, '');
    return p;
  };
  const gate = () => page('stage-acceptance', { projectId, stage: '竣工验收与交付' }).data.prerequisites.materials;
  const start = (p, operation) => p.start(event('', { operation }));
  const m = await open();
  start(m, 'add');
  for (const [key, value] of Object.entries({ name: '缺证旧确认样本', brand: '样例品牌', spec: '样例规格',
    quantity: '5', unit: '箱', date: '2026-12-02', location: '库房东侧' })) m.input(event(value, { key }));
  await shoot(m, 3);
  await shoot(m, 1, 'video');
  await m.save();
  const id = m.data.batch.id;
  store.switchAccount('owner');
  const owner = await open(id);
  start(owner, 'confirm');
  await owner.save();
  assert.equal(gate().state, 'confirmed');
  const saved = memory.materialBatches.find(record => record.id === id);
  const oldConfirm = copy(saved.history[1]), oldPhoto = copy(saved.media[0]);
  saved.media = [oldPhoto];
  saved.history[0].media = [oldPhoto];
  const project = memory.projects.find(item => item.id === projectId);
  project.completionMaterials = require('../miniprogram/utils/material-batch').mergeSummary(project, saved);
  assert.equal(gate().batches[0].status, 'needsEvidence');
  store.switchAccount('manager');
  const patch = await open(id);
  assert.equal(patch.data.batch.actions.supplement, true);
  assert.equal(patch.data.batch.actions.edit, false);
  start(patch, 'supplement');
  await shoot(patch, 2);
  await shoot(patch, 1, 'video');
  await patch.save();
  assert.deepEqual([patch.data.batch.version, patch.data.batch.status], [3, 'pending']);
  assert.equal(gate().batches[0].status, 'pending');
  assert.deepEqual(patch.data.batch.history[1], oldConfirm);
  assert.deepEqual(patch.data.batch.history[2].media[0], oldPhoto);
  await patch.onUnload();
  store.switchAccount('owner');
  const latest = await open(id);
  const shown = [];
  wx.previewImage = args => shown.push(args.current);
  await latest.viewMedia(event('', { id: oldPhoto.id, version: 1 }));
  assert.deepEqual(shown, [oldPhoto.path]);
  start(latest, 'confirm');
  await latest.save();
  assert.deepEqual([latest.data.batch.version, latest.data.batch.status], [4, 'confirmed']);
  assert.equal(gate().state, 'confirmed');
  assert.equal(latest.data.batch.history[2].previousConfirmation.role, '主业主');
  assert.deepEqual(removed, []);
});

test('本机材料：正常项目入口、旧批补拍、首页待办和重交逐批确认', async () => {
  setup('manager');
  const camera = stageCamera();
  const projectId = 'demo-a';
  let route = '';
  wx.navigateTo = values => { route = values.url; };
  const project = page('project', { id: projectId });
  project.openMaterials();
  assert.equal(route, '/pages/materials/index?projectId=demo-a');
  const open = async (options = {}) => {
    const p = page('materials', { projectId, ...options });
    await p.refresh();
    assert.equal(p.data.error, '');
    return p;
  };
  const start = (p, operation) => p.start(event('', { operation }));
  const capture = async p => { await shoot(p, 3); await shoot(p, 1, 'video'); };
  const enter = (p, key, value) => p.input(event(value, { key }));
  const manager = await open();
  await manager.selectBatch(event('', { id: 'demo-old-material' }));
  assert.equal(manager.data.batch.status, 'needsEvidence');
  start(manager, 'supplement');
  await capture(manager);
  await manager.save();
  assert.equal(manager.data.batch.version, 2);
  assert.equal(manager.data.batch.status, 'pending');
  await manager.selectBatch();
  start(manager, 'add');
  for (const [key, value] of Object.entries({ name: '补送示例批', brand: '样例品牌', spec: '样例规格',
    quantity: '5', unit: '箱', date: '2026-12-01', location: '库房东侧' })) enter(manager, key, value);
  manager.toggleSpace(event('', { name: '客卫' }));
  manager.toggleSpace(event('', { name: '厨房' }));
  manager.toggleSpace(event('', { name: '客卫' }));
  assert.equal(manager.data.form.location, '库房东侧、厨房');
  await capture(manager);
  await manager.save();
  const supplied = manager.data.batch.id;
  start(manager, 'edit');
  enter(manager, 'quantity', '6');
  manager.inputNote(event('复核到货单更正数量'));
  await manager.save();
  assert.deepEqual(manager.data.batch.history.map(row => row.form.quantity), ['5', '6']);

  store.switchAccount('owner');
  let home = page('index');
  assert.equal(home.data.materialTasks.length, 2);
  const previous = home.data.materialTasks.find(row => row.id === 'demo-old-material');
  home.openMaterialTasks(event('', { projectId, id: previous.id }));
  const selection = Object.fromEntries(new URL(route, 'https://synthetic.local').searchParams);
  assert.deepEqual(selection, { tasks: '1', projectId, batchId: previous.id });
  const owner = await open(selection);
  start(owner, 'confirm');
  await owner.save();
  home.onShow();
  assert.deepEqual(home.data.materialTasks.map(row => row.id), [supplied]);
  await owner.selectBatch(event('', { id: supplied }));
  start(owner, 'report');
  owner.inputNote(event('请核查补送包装'));
  await owner.save();
  assert.equal(owner.data.batch.status, 'issue');
  store.switchAccount('manager');
  const recheck = await open({ batchId: supplied });
  assert.equal(recheck.data.batch.history[2].note, '请核查补送包装');
  start(recheck, 'resubmit');
  recheck.inputNote(event('包装已核对'));
  await capture(recheck);
  await recheck.save();
  store.switchAccount('owner');
  home = page('index');
  assert.deepEqual(home.data.materialTasks.map(row => row.id), [supplied]);
  const last = await open({ batchId: supplied, tasks: '1' });
  const previews = [];
  wx.previewImage = args => previews.push(args.current);
  for (const row of last.data.batch.history.filter(item => item.media.length)) {
    assert.deepEqual(row.media.map(file => file.type), ['image', 'image', 'image', 'video']);
    for (const file of row.media) {
      await last.viewMedia(event('', { id: file.id, version: row.version }));
      if (file.type === 'video') assert.equal(last.data.playing.url, file.path);
    }
  }
  assert.equal(previews.length, 6);
  start(last, 'confirm');
  await last.save();
  assert.equal(last.data.batch.version, 5);
  home.onShow();
  assert.equal(home.data.materialTasks.length, 0);
  assert.equal(camera.marks.length, 9);
});

test('本机竣工 R1：历史独立送审以及四节点核对', async t => {
  setup('manager');
  stageCamera();
  const projectId = 'demo-completion', stage = '竣工验收与交付';
  const open = () => page('stage-acceptance', { projectId, stage });
  const water = page('stage-acceptance', { projectId, stage: '防水与闭水试验' });
  const completionPage = open();
  t.diagnostic(JSON.stringify({ waterReady: water.data.water.ready,
    version: water.data.stage.version, blocked: completionPage.data.prerequisites.phases }));
  assert.equal(water.data.water.ready, true);
  assert.equal(water.data.stage.version, 7);
  assert.equal(water.data.water.active.length, 4);
  assert.equal((water.data.water.active[1].occurredMs - water.data.water.active[0].occurredMs) / 3600000, 72);
  assert.equal(water.data.water.active[3].secondCoat, true);
  assert.equal(water.data.stage.history[5].evidenceVersion, 5);
  const row = name => memory.stageAcceptances.find(record => record.projectId === projectId && record.stage === name);
  const [apply, submit, accept] = copy(row('保洁').history);
  const waterHistory = copy(row('防水与闭水试验').history);
  const former = [apply, { ...submit, userId: 'synthetic-former-manager' }, { ...accept, userId: 'synthetic-former-owner' }];
  const alternatives = [
    ['保洁', [apply, accept], /保洁/],
    ['保洁', [apply, { ...submit, userId: accept.userId }, accept], /保洁/],
    ['防水与闭水试验', waterHistory.filter(entry => entry.nodeIndex !== 3), /防水与闭水试验/]
  ];
  const snapshot = () => copy([row(stage), memory.projects.find(project => project.id === projectId).status]);
  async function verifyBlocked(p, action) {
    const before = snapshot();
    for (const [name, invalid, error] of alternatives) {
      const history = row(name).history;
      row(name).history = invalid;
      p.refresh();
      assert.deepEqual(p.data.prerequisites.phases, [name]);
      await act(p, action);
      assert.match(p.data.error, error);
      assert.deepEqual(snapshot(), before);
      row(name).history = history;
    }
  }
  await prepareLocalCompletion(completionPage);
  await verifyBlocked(completionPage, 'submit');
  row('保洁').history = former;
  completionPage.refresh();
  assert.deepEqual(completionPage.data.prerequisites.phases, []);
  await act(completionPage, 'submit');
  assert.deepEqual([row(stage).version, row(stage).history.length, snapshot()[1]], [1, 1, '施工中']);
  store.switchAccount('owner');
  const owner = open();
  owner.inputNote(event('已核对，同意交接'));
  await verifyBlocked(owner, 'accept');
  owner.refresh();
  assert.deepEqual(owner.data.prerequisites.phases, []);
  await act(owner, 'accept');
  assert.deepEqual([row(stage).version, row(stage).history.length, snapshot()[1]], [2, 2, 'completed']);
});

test('本机竣工 R1：只补齐旧合成种子，保留已有完工和其他项目资料', async () => {
  setup('manager');
  stageCamera();
  const projectId = 'demo-completion', stage = '竣工验收与交付';
  const open = () => page('stage-acceptance', { projectId, stage });
  const manager = open();
  await prepareLocalCompletion(manager);
  await act(manager, 'submit');
  store.switchAccount('owner');
  const owner = open();
  owner.inputNote(event('原已保存的交付确认意见'));
  await act(owner, 'accept');
  assert.equal(owner.data.stage.version, 2);
  const completionRow = copy(memory.stageAcceptances.find(row => row.projectId === projectId && row.stage === stage));
  const project = copy(memory.projects.find(row => row.id === projectId));
  const prior = memory.stageAcceptances.filter(row => row.projectId === projectId && row.stage !== stage);
  const originalAccept = { version: 1, action: 'accept', label: '主业主验收通过',
    userId: 'owner', role: '主业主', by: '示例主业主', at: memory.seedDate + ' 09:00:00', note: '虚构示例的历史通过记录。' };
  for (const row of prior) Object.assign(row, { version: 1, status: 'passed', history: [{ ...originalAccept }] });
  const edited = prior.find(row => row.stage === '砌墙');
  edited.history[0].note = '已保存的自定义历史';
  const demoA = { projectId: 'demo-a', stage: '防水与闭水试验' };
  const otherWater = memory.stageAcceptances.find(row => row.projectId === demoA.projectId && row.stage === demoA.stage);
  Object.assign(otherWater, { version: 2, status: 'applied', history: [
    { version: 1, action: 'apply', userId: 'waterproof' },
    { version: 2, action: 'waterNode', nodeIndex: 0, occurredMs: 1796180400000, userId: 'manager' }
  ] });
  const unchanged = copy({ schedules: memory.schedules, records: memory.records, issues: memory.issues,
    others: memory.stageAcceptances.filter(row => row.projectId !== projectId) });
  const up = store.read();
  assert.deepEqual(up, store.read());
  assert.deepEqual(up.projects.find(row => row.id === projectId), project);
  assert.deepEqual(up.stageAcceptances.find(row => row.projectId === projectId && row.stage === stage), completionRow);
  assert.deepEqual(up.stageAcceptances.find(row => row.projectId === projectId && row.stage === edited.stage), edited);
  assert.deepEqual({ schedules: up.schedules, records: up.records, issues: up.issues,
    others: up.stageAcceptances.filter(row => row.projectId !== projectId) }, unchanged);
  const water = up.stageAcceptances.find(row => row.projectId === projectId && row.stage === demoA.stage);
  assert.equal(water.version, 7);
  assert.deepEqual(water.history.at(-1), { ...originalAccept, version: 7 });
  assert.equal(up.stageAcceptances.filter(row => row.projectId === projectId && row.version >= 3).length, 9);
  store.write(up);
  assert.deepEqual(up, store.read());
});

test('本机竣工：首页与项目页重交、历史独立取证和完工重进', async () => {
  setup('manager');
  stageCamera();
  const projectId = 'demo-completion', stage = '竣工验收与交付';
  const open = () => page('stage-acceptance', { projectId, stage });
  const otherProject = copy(memory.stageAcceptances.filter(row => row.projectId === 'demo-a'));
  let url;
  wx.navigateTo = options => { url = options.url; };
  const home = page('index');
  assert.equal(home.data.projects.find(row => row.id === projectId).completionTask, '提请竣工验收与交付');
  home.openStageTask(event('', { id: projectId, stage }));
  assert.equal(new URL(url, 'https://synthetic.local').searchParams.get('stage'), stage);
  async function submit(manager, note) {
    assert.equal(manager.data.canApply, false);
    assert.deepEqual(manager.data.prerequisites.phases, []);
    assert.equal(manager.data.prerequisites.materials.state, 'zero');
    manager.inputNote(event(note));
    for (const [key, value] of Object.entries({ items: '钥匙：3\n门卡：2', date: '2026-12-01', people: '示例管家、示例主业主' })) {
      manager.inputHandover(event(value, { key }));
    }
    manager.check(event(manager.data.checks.map((_, i) => String(i))));
    await shoot(manager, 3);
    await act(manager, 'submit');
    assert.equal(manager.data.error, '');
  }
  await submit(open(), '现场复核');
  store.switchAccount('owner');
  const firstReview = open();
  firstReview.inputNote(event('请补充遥控器交接说明'));
  await act(firstReview, 'reject');
  assert.equal(firstReview.data.stage.version, 2);
  assert.equal(firstReview.data.project.status, '施工中');
  store.switchAccount('manager');
  const project = page('project', { id: projectId });
  assert.equal(project.data.completionEntry.label, '补充资料并重交竣工验收');
  project.openStageAcceptance(event('', { stage }));
  assert.equal(new URL(url, 'https://synthetic.local').searchParams.get('stage'), stage);
  const returned = open();
  assert.match(returned.data.reworkInstruction, /遥控器交接说明/);
  await submit(returned, '已补充物品交接记录并重新取证');
  store.switchAccount('owner');
  const lastReview = open();
  lastReview.inputNote(event('现场核对通过，同意交接'));
  await act(lastReview, 'accept');
  const listed = page('index').data.projects.find(row => row.id === projectId);
  assert.equal(listed.status, 'completed');
  assert.match(listed.completionTask, /已完工/);
  const record = open().data;
  assert.equal(record.stage.version, 4);
  assert.ok(record.project.completedAt);
  assert.deepEqual(record.stage.history.map(row => [row.action, row.role, row.media?.length || 0]), [
    ['submit', '管家', 3], ['reject', '主业主', 0], ['submit', '管家', 3], ['accept', '主业主', 0]
  ]);
  assert.equal(new Set(record.stage.history.flatMap(row => (row.media || []).map(file => file.path))).size, 6);
  const previews = [];
  wx.previewImage = values => previews.push(values.current);
  const archived = open();
  for (const row of archived.data.stage.history) for (const file of row.media || []) archived.preview(event('', { path: file.path }));
  assert.equal(previews.length, 6);
  assert.deepEqual(memory.stageAcceptances.filter(row => row.projectId === 'demo-a'), otherProject);
});

for (const returned of [false, true]) {
  test('本机竣工演示：两人从项目页核对' + (returned ? '退回重交的两版清单' : '直接通过的交付清单'), async t => {
    setup('manager');
    const camera = stageCamera();
    const template = require('node:fs').readFileSync(require.resolve('../miniprogram/pages/stage-acceptance/stage-acceptance.wxml'), 'utf8');
    const itemHint = template.match(/<view class="label">交付物品及数量（每行一项）<\/view>([\s\S]*?)<textarea\b[^>]*\bdata-key="items"/);
    assert.ok(itemHint, '填写说明和样例应放在交付物品输入框上方');
    assert.match(itemHint[1], /^\s*<view[^>]*>按下方格式填写：<\/view>\s*<view[^>]*>门禁卡：2<\/view>\s*<view[^>]*>钥匙：3<\/view>\s*$/);
    assert.doesNotMatch(itemHint[1], /&#10;/);
    assert.match(template, /<picker mode="date" data-key="date" bindchange="inputHandover"/);
    assert.match(template, /填写退回原因，再点「退回管家补充资料」。/);
    for (const field of ['items', 'date', 'people']) assert.ok(template.includes('{{handoverErrors.' + field + '}}'));
    const projectId = 'demo-completion', stage = '竣工验收与交付';
    const previews = [];
    wx.previewImage = args => previews.push(args.current);
    let route;
    wx.navigateTo = args => { route = new URL(args.url, 'https://synthetic.local'); };
    function enter(actor, completed = false) {
      const home = page('index');
      const index = home.data.accounts.findIndex(account => account.id === actor);
      assert.ok(index >= 0);
      home.switchAccount(event(index));
      const listed = home.data.projects.find(p => p.id === projectId);
      if (completed) assert.equal(listed.status, 'completed');
      route = null;
      home.openProject(event('', { id: listed.id }));
      assert.equal(route.pathname, '/pages/project/project');
      const project = page('project', Object.fromEntries(route.searchParams));
      assert.equal(project.data.completionEntry.label, listed.completionTask);
      if (completed) assert.equal(listed.completionTask, '已完工 · 查看竣工验收与交付');
      route = null;
      project.openStageAcceptance(event('', { stage }));
      assert.equal(route.pathname, '/pages/stage-acceptance/stage-acceptance');
      assert.deepEqual(Object.fromEntries(route.searchParams), { projectId, stage });
      return page('stage-acceptance', Object.fromEntries(route.searchParams));
    }
    const first = { items: '门禁卡：2\n钥匙：3', date: '2026-12-05', people: '管家' };
    const revised = { ...first, items: first.items + '\n遥控器：1' };
    const reason = '请补记客厅遥控器的数量，并重新拍摄交付现场。';
    async function send(manager, form, note) {
      assert.equal(manager.data.checks.length, 9);
      assert.equal(manager.data.completionBlocked, false);
      const enterFields = fields => {
        for (const [key, value] of Object.entries(fields)) manager.inputHandover(event(value, { key }));
      };
      enterFields(form);
      manager.inputNote(event(note));
      manager.check(event(manager.data.checks.map((_, i) => String(i))));
      await shoot(manager, 3);
      if (manager.data.stage.version === 0) {
        const before = copy(memory), copies = camera.copies.length;
        for (const [fields, errors] of [
          [{ ...form, items: '门禁卡 数量 2.钥匙 3 已全部移交', date: '2026-12/5' }, ['items', 'date']],
          [{ ...form, items: '门禁卡：2\n钥匙：0', date: '2026-02-30', people: ' ' }, ['items', 'date', 'people']],
          [{ ...form, items: '钥匙：3', date: '2026-12/5' }, ['date']]
        ]) {
          enterFields(fields);
          const snapshot = () => copy([manager.data.handover, manager.data.note, manager.data.checked, manager.data.media]);
          const original = snapshot();
          await act(manager, 'submit');
          t.diagnostic(JSON.stringify({ fields, errors: manager.data.handoverErrors, message: manager.data.error,
            copies: camera.copies.length - copies, written: JSON.stringify(memory) !== JSON.stringify(before) }));
          assert.equal(camera.copies.length - copies, 0);
          assert.deepEqual(memory, before);
          assert.deepEqual(snapshot(), original);
          assert.deepEqual(Object.keys(manager.data.handoverErrors), errors);
          if (errors.includes('items')) assert.match(manager.data.handoverErrors.items, fields.items.includes('\n') ? /第 2 行/ : /第 1 行/);
        }
        enterFields(form);
      }
      await act(manager, 'submit');
      assert.equal(manager.data.error, '');
    }
    let manager = enter('manager');
    assert.equal(manager.data.stage.version, 0);
    await send(manager, first, '全屋检查完成，已核对钥匙和门卡');
    let owner = enter('owner');
    const original = copy(owner.data.stage.history[0]);
    assert.deepEqual(original.handover, first);
    assert.equal(original.checks.length, 9);
    assert.equal(original.media.length, 3);
    if (returned) {
      assert.equal(owner.data.note, '');
      await act(owner, 'reject');
      assert.match(owner.data.error, /填写退回原因.*退回管家补充资料/);
      assert.equal(owner.data.stage.version, 1);
      owner.inputNote(event(reason));
      await act(owner, 'reject');
      manager = enter('manager');
      assert.equal(manager.data.stage.version, 2);
      assert.equal(manager.data.project.status, '施工中');
      assert.ok(manager.data.reworkInstruction.includes(reason));
      await send(manager, revised, '已补记遥控器一只，重新拍摄交付现场');
      owner = enter('owner');
      assert.deepEqual(owner.data.stage.history[0], original);
      assert.equal(owner.data.stage.history[1].note, reason);
      assert.deepEqual(owner.data.stage.history[2].handover, revised);
      assert.deepEqual(owner.data.stage.history[2].checks, original.checks);
    }
    const photos = owner.data.stage.history.flatMap(row => (row.media || []).map(file => file.path));
    assert.equal(new Set(photos).size, returned ? 6 : 3);
    for (const path of photos) owner.preview(event('', { path }));
    assert.deepEqual(previews, photos);
    owner.inputNote(event('逐项核对完成，同意交付'));
    await act(owner, 'accept');
    assert.equal(owner.data.error, '');
    const result = copy(owner.data.stage);
    assert.equal(result.version, returned ? 4 : 2);
    const decision = result.history.at(-1);
    assert.equal(decision.role, '主业主');
    assert.equal(decision.action, 'accept');
    assert.notEqual(decision.userId, original.userId);
    assert.ok(decision.at);
    for (const actor of ['manager', 'owner']) {
      const archive = enter(actor, true);
      assert.equal(archive.data.project.completedAt, decision.at);
      assert.deepEqual(archive.data.stage.history, result.history);
      assert.equal(archive.data.statusText, '已完工');
      assert.ok(!archive.data.canInspect && !archive.data.canDecide);
    }
  });
}

test('本机售后关键路径：完工重进、两笔报修、留言与归档', async () => {
  setup('manager');
  const camera = stageCamera(), projectId = 'demo-completion', stage = '竣工验收与交付';
  const active = page('project', { id: projectId });
  let url;
  wx.navigateTo = args => { url = new URL(args.url, 'https://synthetic.invalid'); };
  active.openWarranty();
  assert.equal(url, undefined);
  const beforeCompletion = page('stage-acceptance', { projectId, stage });
  await prepareLocalCompletion(beforeCompletion);
  await act(beforeCompletion, 'submit');
  store.switchAccount('owner');
  const ownerReview = page('stage-acceptance', { projectId, stage });
  ownerReview.inputNote(event('本地合成交付确认'));
  await act(ownerReview, 'accept');
  assert.equal(ownerReview.data.project.status, 'completed');
  const archive = () => copy({ projects: memory.projects, stages: memory.stageAcceptances, records: memory.records });
  const before = archive(), opened = [], copies = new Set();
  const system = wx.getFileSystemManager;
  wx.getFileSystemManager = () => ({ ...system(),
    copyFile: args => { copies.add(args.destPath); system().copyFile(args); },
    unlink: ({ filePath, success }) => { copies.delete(filePath); success(); }
  });
  wx.previewImage = args => opened.push(args.current);
  wx.chooseMessageFile = async () => ({ tempFiles: [{ path: 'synthetic-warranty-video.mp4', name: '合成售后.mp4', size: 1000, type: 'video/mp4' }] });
  const open = async (actor, id) => {
    store.switchAccount(actor);
    const home = page('index');
    assert.equal(home.data.projects.find(row => row.id === projectId).status, 'completed');
    home.openProject(event('', { id: projectId }));
    assert.equal(url.pathname, '/pages/project/project');
    const project = page('project', Object.fromEntries(url.searchParams));
    project.openWarranty();
    assert.equal(url.pathname, '/pages/warranty/index');
    const w = page('warranty', Object.fromEntries(url.searchParams));
    await w.refresh();
    if (id) await w.select(event('', { id }));
    assert.equal(w.data.error, '');
    return w;
  };
  async function submit(p, op, values) {
    p.start(event('', { operation: op }));
    assert.equal(p.data.operation, op);
    for (const [key, value] of Object.entries(values)) p.input(event(value, { key }));
    await p.save();
    assert.equal(p.data.error, '');
    return p.data.warranty;
  }
  const family = await open('family');
  const form = { title: '合成文字售后', location: '厨房', description: '虚构松动，需复查' };
  const first = await submit(family, 'report', form);
  const primary = await open('owner');
  primary.start(event('', { operation: 'report' }));
  for (const [key, value] of Object.entries({ ...form, title: '合成影像售后' })) primary.input(event(value, { key }));
  await primary.choose(event('', { source: 'camera', type: 'image' }));
  await primary.choose(event('', { source: 'file', type: 'video' }));
  await primary.save();
  assert.equal(primary.data.error, '');
  const second = primary.data.warranty;
  assert.deepEqual(second.history[0].media.map(file => [file.type, file.source]), [['image', 'camera'], ['video', 'file']]);
  assert.ok(camera.marks.some(mark => mark.includes('拍摄时间')));
  const manager = await open('manager', second.id);
  for (const { id } of second.history[0].media) await manager.openMedia(event('', { id, version: 1 }));
  assert.ok(copies.has(opened[0]));
  assert.ok(copies.has(manager.data.playing.url));
  await submit(manager, 'follow', { note: '现场复查后记录进展' });
  await submit(await open('owner', second.id), 'close', { note: '确认修复完成' });
  const done = await submit(await open('family', second.id), 'comment', { note: '已解决后的回访留言' });
  assert.equal(done.status, 'closed');
  assert.equal((await open('family', first.id)).data.warranty.status, 'checking');
  assert.deepEqual(memory.warrantyAudits.map(row => [row.operation, row.role, row.version]), [
    ['report', '家庭成员', 1], ['report', '主业主', 1], ['follow', '管家', 2], ['close', '主业主', 3], ['comment', '家庭成员', 4]
  ]);
  const historicallyNamed = ['owner', 'manager', 'owner', 'family'].map(id => memory.accounts.find(row => row.id === id).name);
  assert.deepEqual(done.history.map(row => row.actorName), historicallyNamed);
  assert.deepEqual(memory.warrantyAudits.filter(row => row.warrantyId === second.id).map(row => row.actorName), historicallyNamed);
  const adjusted = store.read();
  adjusted.accounts.find(row => row.id === 'family').name = '合成家人改名';
  adjusted.accounts.find(row => row.id === 'manager').name = '合成管家改名';
  adjusted.members.find(row => row.projectId === projectId && row.userId === 'family').status = 'left';
  delete adjusted.warranties.find(row => row.id === first.id).history[0].actorName;
  store.write(adjusted);
  const historical = await open('owner', second.id);
  assert.deepEqual(historical.data.history.map(row => row.actorName), historicallyNamed);
  const legacy = await open('owner', first.id);
  assert.equal(legacy.data.history[0].actorName, undefined);
  assert.equal(legacy.data.history[0].actorLabel, 'family');
  assert.equal(legacy.data.history[0].role, '家庭成员');
  assert.deepEqual(archive(), before);
});

test('拆改验收：两次独立三照、五项检查、同阶段阻断与显式通过', async () => {
  setup('demolition');
  const { marks, copies } = stageCamera();
  const project = page('project', { id: 'demo-a' });
  assert.equal(project.data.stageEntry.label, '申请拆改验收');
  let url;
  wx.navigateTo = options => { url = options.url; };
  project.openStageAcceptance();
  assert.equal(url, '/pages/stage-acceptance/stage-acceptance?projectId=demo-a');
  const worker = stagePage();
  worker.inputNote(event('拆改已完成，管线已保护'));
  await shoot(worker, 2);
  await shoot(worker, 1, 'video');
  await act(worker, 'apply');
  assert.equal(worker.data.stage.version, 0);
  assert.match(worker.data.error, /3 张/);
  await shoot(worker, 1);
  failWrite = true;
  await act(worker, 'apply');
  assert.equal(worker.data.media.length, 4);
  assert.equal(memory.stageAcceptances[0].version, 0);
  failWrite = false;
  await Promise.all([act(worker, 'apply'), act(worker, 'apply')]);
  assert.equal(copies.length, 4, '失败后只重试写记录');
  store.switchAccount('manager');
  assert.equal(page('index').data.projects[0].stageTask, '待我检查拆改阶段');
  const manager = stagePage();
  manager.inputNote(event('现场核对全部拆改项'));
  manager.check(event(allChecks));
  await act(manager, 'submit');
  assert.match(manager.data.error, /3 张/);
  await shoot(manager, 3);
  manager.check(event(allChecks.slice(1)));
  await act(manager, 'submit');
  assert.match(manager.data.error, /5 项/);
  manager.check(event(allChecks));
  await act(manager, 'submit');
  assert.equal(manager.data.stage.status, 'review');
  assert.equal(marks.length, 6);
  assert.ok(marks.every(mark => mark.startsWith('拍摄时间 ')));
  assert.equal(new Set(copies).size, 7);
  store.switchAccount('owner');
  const home = page('index');
  assert.equal(home.data.projects[0].stageTask, '待我验收拆改阶段');
  home.openStageTask(event('', { id: 'demo-a' }));
  const owner = stagePage();
  assert.equal(owner.data.openCount, 1);
  assert.equal(owner.data.issues.length, 1);
  await act(owner, 'accept');
  assert.match(owner.data.error, /1 项问题/);
  owner.toggleIssue(event('', { id: owner.data.issues[0].id }));
  owner.processIssue(event('', { action: 'agree' }));
  assert.equal(owner.data.openCount, 0);
  assert.equal(owner.data.stage.status, 'review');
  assert.equal(memory.issues.find(i => i.stage === '砌墙').status, 'checking');
  const original = copy(memory.issues[0]);
  memory.issues.push({ ...original, id: 'late-issue', status: 'awaiting_owner' });
  memory.issues.push({ ...original, projectId: 'demo-b', id: 'other-project', status: 'checking' });
  await act(owner, 'accept');
  assert.equal(owner.data.stage.status, 'review');
  assert.equal(owner.data.openCount, 1);
  owner.toggleIssue(event('', { id: 'late-issue' }));
  owner.inputIssueNote(event('请标出复测位置'));
  owner.processIssue(event('', { action: 'object' }));
  store.switchAccount('manager');
  const recheck = stagePage();
  recheck.toggleIssue(event('', { id: 'late-issue' }));
  recheck.inputIssueNote(event('已核对门洞两侧'));
  recheck.inputBasis(event('交底图 A-02'));
  recheck.processIssue(event('', { action: 'explain' }));
  store.switchAccount('owner');
  owner.refresh();
  owner.processIssue(event('', { action: 'agree' }));
  assert.equal(owner.data.openCount, 0);
  assert.equal(owner.data.stage.status, 'review');
  await Promise.all([act(owner, 'accept'), act(owner, 'accept')]);
  const final = stagePage().data.stage;
  assert.equal(final.status, 'passed');
  assert.deepEqual(final.history.map(h => [h.action, h.userId]), [['apply','demolition'], ['submit','manager'], ['accept','owner']]);
  assert.equal(final.history[1].checks.length, 5);
  assert.equal(page('index').data.projects[0].stageTask, '');
  assert.equal(page('project', { id: 'demo-a' }).data.stageEntry.label, '查看拆改验收结果');
});

test('拆改退回：两种退回均重新取证；兼任、旧页面与非本项目身份被拦截', async () => {
  setup('demolition');
  stageCamera();
  async function submitEvidence(user, action) {
    store.switchAccount(user);
    const p = stagePage();
    p.inputNote(event('本次现场记录'));
    p.check(event(allChecks));
    await shoot(p, 3);
    await act(p, action);
    assert.equal(p.data.error, '');
    return p;
  }
  await submitEvidence('demolition', 'apply');
  store.switchAccount('manager');
  const manager = stagePage();
  await act(manager, 'sendBack');
  assert.equal(manager.data.stage.status, 'applied');
  manager.inputNote(event('请补做梁边保护'));
  await act(manager, 'sendBack');
  assert.equal(manager.data.stage.status, 'working');
  store.switchAccount('demolition');
  const home = page('index');
  const project = page('project', { id: 'demo-a' });
  assert.equal(home.data.projects[0].stageTask, '查看拆改退回原因，返工后再申请');
  assert.equal(project.data.stageEntry.label, home.data.projects[0].stageTask);
  const routes = [];
  wx.navigateTo = options => routes.push(options.url);
  home.openStageTask(event('', { id: 'demo-a' }));
  assert.deepEqual(routes, ['/pages/stage-acceptance/stage-acceptance?projectId=demo-a']);
  assert.equal(stagePage().data.reworkInstruction, '管家退回原因：请补做梁边保护');
  await submitEvidence('demolition', 'apply');
  home.openStageTask(event('', { id: 'demo-a' }));
  assert.equal(routes.length, 1);
  assert.equal(home.data.projects[0].stageTask, '');
  await submitEvidence('manager', 'submit');
  memory.members.find(m => m.userId === 'manager').roles.push('主业主');
  memory.projects[0].primaryOwnerId = 'manager';
  const both = stagePage();
  assert.equal(both.data.submittedBySelf, true);
  await act(both, 'reject');
  assert.equal(both.data.stage.status, 'review');
  memory.projects[0].primaryOwnerId = 'owner';
  store.switchAccount('owner');
  const owner = stagePage();
  owner.inputNote(event('门洞收口仍需处理'));
  await act(owner, 'reject');
  assert.equal(owner.data.stage.status, 'returned');
  store.switchAccount('demolition');
  assert.equal(stagePage().data.canApply, false);
  store.switchAccount('manager');
  const arrangement = stagePage();
  home.onShow();
  assert.equal(home.data.projects[0].stageTask, '待我安排拆改返工');
  arrangement.inputNote(event('修正收口后重新申请'));
  await act(arrangement, 'arrange');
  assert.equal(arrangement.data.stage.status, 'working');
  store.switchAccount('demolition');
  home.onShow();
  project.onShow();
  assert.equal(home.data.projects[0].stageTask, '查看拆改返工安排，完成后再申请');
  assert.equal(project.data.stageEntry.label, home.data.projects[0].stageTask);
  project.openStageAcceptance();
  assert.equal(routes.length, 2);
  const stale = stagePage();
  assert.equal(stale.data.reworkInstruction, '管家返工安排：修正收口后重新申请');
  assert.deepEqual(stale.data.reworkEvidence.map(row => row.version), [3, 4]);
  await submitEvidence('demolition', 'apply');
  await act(stale, 'apply');
  assert.equal(memory.stageAcceptances[0].history.length, 7);
  assert.equal(stale.data.stage.status, 'applied');
  const originalIds = memory.stageAcceptances[0].history.filter(h => h.media).flatMap(h => h.media.map(m => m.id));
  assert.equal(new Set(originalIds).size, 12);
  store.switchAccount('electric');
  home.onShow();
  assert.equal(home.data.projects[0].stageTask, '');
  project.onShow();
  assert.equal(project.data.stageEntry.label, '查看拆改验收进度');
  assert.equal(stagePage().data.canApply, false);
  store.switchAccount('other');
  project.openStageAcceptance();
  assert.equal(routes.length, 2);
  assert.equal(stagePage().data.stage, null);
});
test('本机旧问题须由管家核对阶段，原版本和原检查说明继续保留', () => {
  setup('owner');
  const original = memory.issues.find(i => i.stage === '拆改');
  delete original.stage;
  const history = copy(original.history);
  const owner = stagePage();
  assert.equal(owner.data.openCount, 1);
  owner.toggleIssue(event('', { id: original.id }));
  owner.setData({ localStage: '砌墙' });
  owner.processIssue(event('', { action: 'classify' }));
  assert.equal(memory.issues[0].stage, undefined);
  store.switchAccount('manager');
  const manager = stagePage();
  manager.toggleIssue(event('', { id: original.id }));
  manager.selectLocalStage(event(manager.data.localStages.indexOf('砌墙')));
  manager.processIssue(event('', { action: 'classify' }));
  assert.equal(manager.data.openCount, 0);
  assert.deepEqual(memory.issues[0].history, history);
  assert.equal(memory.issues[0].stageReviewedBy, 'manager');
  assert.equal(memory.issues[0].version, original.version);
});

test('旧本机示例升级保留原施工数据，重复读取不会增加验收或示例身份', () => {
  setup();
  delete memory.stageAcceptances;
  delete memory.issues;
  memory.projects = memory.projects.filter(p => p.id !== 'demo-completion');
  memory.members = memory.members.filter(m => m.projectId !== 'demo-completion');
  delete memory.projects[0].primaryOwnerId;
  memory.accounts = memory.accounts.filter(a => a.id !== 'demolition');
  memory.members = memory.members.filter(m => m.userId !== 'demolition');
  memory.records.push({ id: 'existing-record', note: '升级前的记录' });
  const records = copy(memory.records), schedules = copy(memory.schedules);
  assert.deepEqual(store.read(), store.read());
  store.switchAccount('demolition');
  assert.deepEqual(memory.records, records);
  assert.deepEqual(memory.schedules, schedules);
  assert.deepEqual(memory.stageAcceptances.filter(s => s.projectId === 'demo-a').map(s => s.stage), ['拆改', '砌墙', '水电隐蔽工程', '防水与闭水试验', '泥瓦铺贴', '木工施工', '油漆施工', '美缝', '安装与收口', '保洁']);
  assert.equal(memory.stageAcceptances.filter(s => s.projectId === 'demo-completion').length, 11);
  assert.equal(memory.accounts.filter(a => a.id === 'painter').length, 1);
  assert.equal(memory.members.filter(m => m.projectId === 'demo-a' && m.userId === 'painter').length, 1);
  assert.equal(memory.accounts.filter(a => a.id === 'groutWorker').length, 1);
  assert.equal(memory.members.filter(m => m.projectId === 'demo-a' && m.userId === 'groutWorker').length, 1);
  assert.equal(memory.accounts.filter(a => a.id === 'installer').length, 1);
  assert.equal(memory.members.filter(m => m.projectId === 'demo-a' && m.userId === 'installer').length, 1);
  assert.equal(memory.accounts.filter(a => a.id === 'cleaner').length, 1);
  assert.equal(memory.members.filter(m => m.projectId === 'demo-a' && m.userId === 'cleaner').length, 1);
  assert.equal(memory.accounts.filter(a => a.id === 'demolition').length, 1);
  assert.equal(memory.members.filter(m => m.userId === 'demolition').length, 1);
  assert.equal(stagePage().data.canApply, true);
});

test('本机防水四节点：渗漏、重新注水、边界计时、末节点更正与业主历史看图', async t => {
  const stage = '防水与闭水试验', projectId = 'demo-a';
  const open = () => page('stage-acceptance', { projectId, stage });
  let minute = 0;
  t.mock.method(Date, 'now', () => Date.UTC(2026,10,1) + minute * 60000);
  setup('waterproof');
  const camera = stageCamera();
  assert.equal(page('index').data.projects[0].waterproofTask, '申请防水与闭水试验验收');
  const worker = open();
  worker.inputNote(event('防水施工完成')); await shoot(worker,3); await act(worker,'apply');
  store.switchAccount('manager');
  let manager = open();
  const save = async (n, result, action='waterNode') => {
    manager.inputNote(event('节点水位与现场情况 ' + minute));
    if (result) manager.chooseOutcome(event(result));
    await shoot(manager,n);
    await act(manager,action);
  };
  await save(3);
  assert.equal(manager.data.nodeForm.hours,72);
  minute=30; await save(3,'failed');
  const failures = [manager.data.stage.history.at(-1)];
  assert.equal(manager.data.nodeForm.refill,true);
  const rules = require('../miniprogram/utils/stage-acceptance');
  const skipped = { nodeIndex:2, note:'尝试提前回填', media:[] };
  const failedVersion = manager.data.stage.version;
  assert.throws(()=>rules.apply(memory,projectId,'manager',failedVersion,'waterNode',skipped,'本地记录',stage),/节点进度/);
  assert.throws(()=>rules.apply(memory,projectId,'manager',failedVersion,'waterCorrect',
    {...skipped,nodeIndex:1,correctVersion:failedVersion,outcome:'passed',reason:'尝试覆盖失败'},'本地记录',stage),/节点进度/);
  await act(manager,'submit'); assert.match(manager.data.error,/四个防水/);
  minute=60; await save(3);
  minute+=72*60-1; await save(3,'passed'); assert.match(manager.data.error,/72 小时/);
  assert.equal(manager.data.media.length,3);
  minute++; await act(manager,'waterNode');
  assert.equal(manager.data.nodeForm.index,2);
  await save(3); await save(3);
  assert.equal(manager.data.water.ready,true);
  const firstPass = manager.data.stage.history.at(-1);
  manager.pickCorrection(event('3'));
  await save(3,null,'waterCorrect'); assert.match(manager.data.error,/更正原因/);
  manager.inputReason(event('补充关键部位')); await act(manager,'waterCorrect');
  const corrected = manager.data.stage.history.at(-1);
  assert.equal(corrected.correctVersion,firstPass.version);
  assert.notDeepEqual(corrected.media,firstPass.media);
  const copies = camera.copies.length;
  manager.inputNote(event('四节点齐备'));
  manager.check(event(manager.data.checks.slice(1).map((_,i)=>String(i))));
  await act(manager,'submit'); assert.match(manager.data.error,/9 项/);
  manager.check(event(manager.data.checks.map((_,i)=>String(i)))); await act(manager,'submit');
  const submission = manager.data.stage.history.at(-1);
  assert.equal(submission.evidenceVersion,corrected.version);
  assert.deepEqual(submission.media,corrected.media);
  assert.equal(camera.copies.length,copies);
  store.switchAccount('owner');
  const owner = open(), views=[];
  wx.previewImage = ({current}) => views.push(current);
  for (const failure of failures) {
    assert.deepEqual(owner.data.stage.history.find(row=>row.version===failure.version),failure);
    for (const file of failure.media) owner.preview(event('',{path:file.path}));
  }
  owner.preview(event('',{path:'unknown'}));
  assert.deepEqual(views,failures.flatMap(row=>row.media.map(file=>file.path)));
  await act(owner,'accept');
  assert.equal(owner.data.stage.status,'passed');
  assert.equal(page('project',{id:projectId}).data.waterproofEntry.label,'查看防水与闭水试验验收结果');
});

test('防水节点只对在册管家开放，过期版本、旧照片和跨次更正不能推进', async () => {
  setup('waterproof'); stageCamera();
  const stageName='防水与闭水试验', projectId='demo-a';
  const api=require('../miniprogram/utils/stage-acceptance');
  const open=()=>page('stage-acceptance',{projectId,stage:stageName});
  const worker=open(); worker.inputNote(event('申请')); await shoot(worker,3); await act(worker,'apply');
  const write=(version,form,action='waterNode')=>api.apply(memory,projectId,memory.currentUserId,version,action,form,'本地记录',stageName);
  const form={note:'检查',nodeIndex:0,media:[]};
  assert.throws(()=>write(1,form),/不允许/);
  store.switchAccount('manager');
  const manager=open(); manager.inputNote(event('注水')); await shoot(manager,3); await act(manager,'waterNode');
  assert.throws(()=>write(1,form),/进度已变化/);
  const old=manager.data.stage.history.at(-1).media;
  assert.throws(()=>write(2,{...form,nodeIndex:1,outcome:'failed',media:old.map(f=>({...f,version:2}))}),/重复提交/);
  assert.throws(()=>write(2,{...form,correctVersion:99,reason:'旧版'},'waterCorrect'),/节点进度/);
  manager.inputNote(event('返工')); await act(manager,'sendBack');
  store.switchAccount('waterproof');
  const retry=open(); retry.inputNote(event('重新申请')); await shoot(retry,3); await act(retry,'apply');
  store.switchAccount('manager');
  assert.equal(open().data.nodeForm.index,0);
  assert.deepEqual(open().data.stage.history[1].media,old);
});

for (const [stage, account, key, count] of [
  ['泥瓦铺贴', 'mason', 'tiling', 9], ['木工施工', 'carpenter', 'carpentry', 7],
  ['油漆施工', 'painter', 'painting', 9], ['美缝', 'groutWorker', 'grouting', 9],
  ['安装与收口', 'installer', 'installation', 10], ['保洁', 'cleaner', 'cleaning', 9]
]) test('闭水等待期间，' + stage + '可独立验收并保留其他阶段原记录', async () => {
  setup('waterproof');
  stageCamera();
  const projectId = 'demo-a';
  const open = stage => page('stage-acceptance', { projectId, stage });
  const water = open('防水与闭水试验');
  water.inputNote(event('防水已完成'));
  await shoot(water, 3);
  await act(water, 'apply');
  store.switchAccount('manager');
  const managerWater = open('防水与闭水试验');
  managerWater.inputNote(event('首次注水 5 厘米'));
  await shoot(managerWater, 3);
  await act(managerWater, 'waterNode');
  assert.equal(managerWater.data.nodeForm.hours, 72);
  const waterBefore = copy(managerWater.data.stage);
  const masonryBefore = copy(open('砌墙').data.stage);
  const otherStage = stage === '木工施工' ? '泥瓦铺贴' : '木工施工';
  const otherBefore = copy(open(otherStage).data.stage);
  const otherRecordsBefore = copy(memory.stageAcceptances.filter(row => row.stage !== stage));

  store.switchAccount(account);
  const home = page('index');
  assert.equal(home.data.projects[0][key + 'Task'], '申请' + stage + '验收');
  let route;
  wx.navigateTo = options => { route = options.url; };
  home.openStageTask(event('', { id: projectId, stage }));
  assert.equal(new URL(route, 'https://synthetic.local').searchParams.get('stage'), stage);
  const worker = open(stage);
  worker.inputNote(event(stage + '示例'));
  await shoot(worker, 2);
  await act(worker, 'apply');
  assert.match(worker.data.error, /3 张/);
  assert.equal(worker.data.stage.version, 0);
  await shoot(worker, 1);
  await act(worker, 'apply');
  store.switchAccount('manager');
  const project = page('project', { id: projectId });
  assert.equal(project.data[key + 'Entry'].label, '待我检查' + stage + '阶段');
  route = '';
  project.openStageAcceptance(event('', { stage }));
  assert.equal(new URL(route, 'https://synthetic.local').searchParams.get('stage'), stage);
  const manager = open(stage);
  assert.equal(manager.data.checks.length, count);
  manager.inputNote(event('已核对' + stage + '各项'));
  manager.check(event(manager.data.checks.map((_, i) => String(i))));
  await shoot(manager, 3);
  await act(manager, 'submit');
  store.switchAccount('owner');
  const owner = open(stage);
  await act(owner, 'accept');
  assert.equal(owner.data.stage.version, 3);
  assert.equal(page('project', { id: projectId }).data[key + 'Entry'].label, '查看' + stage + '验收结果');
  const guide = {
    '油漆施工': /按房间保留基层、腻子、底漆和面漆.*问题整改.*最终现场照片不能替代.*施工遍数和平整度按项目约定/,
    '美缝': /按房间记录颜色样板、清缝情况、完成效果和问题整改结果.*施工温度、清缝深度和固化时间按所用产品说明及团队施工标准执行/,
    '安装与收口': /按房间和安装类别拍摄完成效果、功能测试以及问题整改结果.*隐蔽管线沿用水电阶段记录.*燃气设备及燃气管道由具备相应条件的人员按照项目所在地要求安装和检查/,
    '保洁': /按房间拍摄保洁后的全景和重点位置，记录遗留物品、未完成区域及问题整改结果/
  }[stage];
  if (guide) {
    assert.match(manager.data.photoGuide, guide);
    assert.deepEqual(owner.data.stage.history.map(row => row.media?.length || 0), [3, 3, 0]);
    const previews = [];
    wx.previewImage = options => previews.push(options.current);
    for (const file of owner.data.stage.history.flatMap(row => row.media || [])) {
      owner.preview(event('', { path: file.path }));
    }
    assert.equal(new Set(previews).size, 6);
    home.onShow();
    assert.equal(home.data.projects[0][key + 'Task'], '查看' + stage + '验收结果');
    route = '';
    home.openStageTask(event('', { id: projectId, stage }));
    assert.equal(new URL(route, 'https://synthetic.local').searchParams.get('stage'), stage);
    assert.equal(open('防水与闭水试验').data.water.next.earliest,
      time(new Date(Math.ceil((waterBefore.history[1].occurredMs + 72 * 3600000) / 1000) * 1000)));
  }
  assert.deepEqual(memory.stageAcceptances.filter(row => row.stage !== stage), otherRecordsBefore);
  assert.deepEqual(open('防水与闭水试验').data.stage, waterBefore);
  assert.deepEqual(open('砌墙').data.stage, masonryBefore);
  assert.deepEqual(open(otherStage).data.stage, otherBefore);
});

test('水电隐蔽工程本机示例：水电师傅从首页申请，管家与主业主从项目进入', async () => {
  setup('electric');
  stageCamera();
  const stage = '水电隐蔽工程', projectId = 'demo-a';
  const open = () => page('stage-acceptance', { projectId, stage });
  const home = page('index');
  assert.equal(home.data.projects[0].utilitiesTask, '申请水电隐蔽工程验收');
  let route;
  wx.navigateTo = options => { route = options.url; };
  home.openStageTask(event('', { id: projectId, stage }));
  assert.equal(new URL(route, 'https://synthetic.local').searchParams.get('stage'), stage);
  const worker = open();
  assert.equal(worker.data.statusText, '待水电师傅申请');
  assert.match(worker.data.photoGuide, /给水打压结果、排水测试/);
  worker.inputNote(event('封闭前已记录各房间点位和管线'));
  await shoot(worker, 2);
  await act(worker, 'apply');
  assert.equal(worker.data.stage.version, 0);
  await shoot(worker, 1);
  await act(worker, 'apply');
  assert.equal(worker.data.stage.version, 1, worker.data.error);
  store.switchAccount('manager');
  const project = page('project', { id: projectId });
  assert.equal(project.data.utilitiesEntry.label, '待我检查水电隐蔽工程阶段');
  project.openStageAcceptance(event('', { stage }));
  assert.equal(new URL(route, 'https://synthetic.local').searchParams.get('stage'), stage);
  const manager = open();
  assert.equal(manager.data.checks.length, 9);
  manager.inputNote(event('已核对点位、回路和试验记录'));
  await shoot(manager, 3);
  manager.check(event(manager.data.checks.map((_, i) => String(i))));
  await act(manager, 'submit');
  store.switchAccount('owner');
  const owner = open();
  assert.equal(owner.data.canDecide, true);
  await act(owner, 'accept');
  assert.deepEqual(owner.data.stage.history.map(row => row.role), ['师傅', '管家', '主业主']);
  assert.equal(page('project', { id: projectId }).data.utilitiesEntry.label, '查看水电隐蔽工程验收结果');
});

test('砌墙本机验收：旧项目升级、泥瓦入口、七项检查与本阶段问题', async () => {
  setup('demolition');
  stageCamera();
  const open = () => page('stage-acceptance', { projectId: 'demo-a', stage: '砌墙' });
  const demolition = stagePage();
  demolition.inputNote(event('拆改完工'));
  await shoot(demolition, 3);
  await act(demolition, 'apply');
  const saved = copy(memory.stageAcceptances[0]);
  memory.stageAcceptances = [saved];
  assert.equal(open().data.canApply, false);
  store.switchAccount('mason');
  const home = page('index');
  assert.equal(home.data.projects[0].masonryTask, '申请砌墙验收');
  let route;
  wx.navigateTo = options => { route = options.url; };
  home.openStageTask(event('', { id: 'demo-a', stage: '砌墙' }));
  assert.equal(new URL(route, 'https://synthetic.local').searchParams.get('stage'), '砌墙');
  const worker = open();
  worker.inputNote(event('隔墙与门洞已完成'));
  await shoot(worker, 3);
  await act(worker, 'apply');
  store.switchAccount('manager');
  assert.equal(page('project', { id: 'demo-a' }).data.masonryEntry.label, '待我检查砌墙阶段');
  const manager = open();
  manager.inputNote(event('按图复核七项'));
  await shoot(manager, 3);
  manager.check(event(['0','1','2','3','4','5']));
  await act(manager, 'submit');
  assert.match(manager.data.error, /7 项砌墙/);
  manager.check(event(['0','1','2','3','4','5','6']));
  await act(manager, 'submit');
  assert.equal(manager.data.stage.status, 'review', manager.data.error);
  store.switchAccount('owner');
  const owner = open();
  await act(owner, 'accept');
  assert.match(owner.data.error, /1 项问题/);
  store.switchAccount('manager');
  manager.refresh();
  manager.toggleIssue(event('', { id: 'demo-masonry-wall' }));
  manager.inputIssueNote(event('已复测隔墙定位'));
  manager.inputBasis(event('图纸与现场尺寸一致'));
  manager.processIssue(event('', { action: 'explain' }));
  store.switchAccount('owner');
  owner.refresh();
  owner.toggleIssue(event('', { id: 'demo-masonry-wall' }));
  owner.processIssue(event('', { action: 'agree' }));
  await act(owner, 'accept');
  assert.equal(open().data.stage.status, 'passed', owner.data.error);
  assert.deepEqual(memory.stageAcceptances[0], saved);
  assert.equal(memory.issues.find(i => i.stage === '拆改').status, 'awaiting_owner');
  assert.equal(open().data.stage.history[1].checks.length, 7);
});

test('在途拍摄时失去拆改工种，撤下旧草稿并丢弃迟到素材', async () => {
  setup('demolition');
  const { marks } = stageCamera();
  const worker = stagePage();
  await shoot(worker, 1);
  worker.inputNote(event('待验收'));
  const choose = wx.chooseMedia;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  wx.chooseMedia = async options => { await gate; return choose(options); };
  const capture = shoot(worker, 1);
  memory.members.find(m => m.userId === 'demolition').trades = ['泥瓦'];
  release();
  await capture;
  assert.equal(worker.data.canApply, false);
  assert.equal(worker.data.busy, false);
  assert.equal(worker.data.media.length, 0);
  assert.equal(worker.data.note, '');
  assert.equal(marks.length, 1);
  assert.equal(memory.stageAcceptances[0].history.length, 0);
});

function fillRecord(record) {
  record.toggleSpace(event('', { name: '厨房' }));
  record.inputNote(event('虚构测试：完成定位。'));
}

test('页面流程：管家调整→师傅两照拒绝、三照发布→业主查看→重新加载', async () => {
  setup();
  let index = page('index');
  assert.deepEqual(index.data.projects.map(project => project.id), ['demo-a', 'demo-completion']);
  assert.equal(index.data.projects.find(project => project.id === 'demo-a').activeCount, 2);
  const schedule = page('schedule', { projectId: 'demo-a', id: 'electric-plan' });
  schedule.input(event('虚构测试：更新后的本次施工内容', { field: 'content' }));
  schedule.save();
  assert.equal(memory.schedules[0].version, 2);
  store.switchAccount('electric');
  const project = page('project', { id: 'demo-a' });
  const record = page('record', { projectId: 'demo-a' }); stack = [project, record];
  assert.equal(record.data.schedule.content, '虚构测试：更新后的本次施工内容');
  assert.equal(record.data.schedule.trade, '水电');
  fillRecord(record);
  record.capture(event('', { type: 'image' })); record.capture(event('', { type: 'image' }));
  await record.submit();
  assert.match(record.data.submitError, /至少/); assert.equal(memory.records.length, 2);
  record.capture(event('', { type: 'image' }));
  await Promise.all([record.submit(), record.submit()]);
  assert.equal(memory.records.length, 3);
  assert.equal(project.data.tab, 'records');
  store.switchAccount('owner');
  const owner = page('project', { id: 'demo-a' });
  assert.equal(owner.data.canManage, false); assert.equal(owner.data.records[0].note, '虚构测试：完成定位。');
  assert.equal(owner.data.updatedCount, 1);
  const again = page('project', { id: 'demo-a' });
  assert.equal(again.data.records.length, 3);
  again.filterRecords(event(shift(day(), -3))); assert.equal(again.data.records.length, 0);
  again.allRecords(); assert.equal(again.data.records.length, 3);
});

test('新增安排按示例工种预选对应阶段，管家仍可手动改选', () => {
  setup();
  const schedule = page('schedule', { projectId: 'demo-a' });
  assert.equal(schedule.data.form.trade, '水电');
  assert.equal(schedule.data.form.stage, '水电隐蔽工程');
  schedule.changeTrade(event(1));
  assert.equal(schedule.data.form.trade, '泥瓦');
  assert.equal(schedule.data.form.stage, '砌墙');
  assert.equal(schedule.data.form.workerId, 'mason');
  schedule.changeStage(event(4));
  assert.equal(schedule.data.form.stage, '泥瓦铺贴');
});

test('页面流程：位置多选与自由文字共存，移除照片后仍可用单视频发布', async () => {
  setup('electric');
  const record = page('record', { projectId: 'demo-a' });
  record.inputLocation(event('厨房、楼梯间'));
  record.toggleSpace(event('', { name: '主卧' }));
  record.toggleSpace(event('', { name: '厨房' }));
  assert.equal(record.data.location, '楼梯间、主卧');
  record.inputNote(event('虚构视频测试'));
  record.capture(event('', { type: 'image' }));
  record.removeMedia(event('', { id: record.data.media[0].id }));
  record.capture(event('', { type: 'video' }));
  await record.submit();
  assert.equal(memory.records.at(-1).media[0].duration, 15);
  assert.equal(memory.records.at(-1).location, '楼梯间、主卧');
});

test('页面流程：本机保存失败保留表单和影像，重试不重复生成记录', async () => {
  setup('electric');
  const record = page('record', { projectId: 'demo-a' }); fillRecord(record);
  record.capture(event('', { type: 'video' }));
  failWrite = true;
  await record.submit();
  assert.equal(memory.records.length, 2); assert.match(record.data.submitError, /空间不足/);
  assert.equal(record.data.note, '虚构测试：完成定位。'); assert.equal(record.data.media.length, 1);
  failWrite = false; await record.submit(); await record.submit();
  assert.equal(memory.records.length, 3);
});

test('文件保存失败后重试复用成功文件，全部完成才可发布', async () => {
  setup(); let attempts = []; let failOnce = true;
  wx.getFileSystemManager = () => ({ copyFile: options => { attempts.push(options.srcPath); if (options.srcPath === 'second' && failOnce) { failOnce = false; options.fail(new Error('模拟文件保存失败')); } else options.success(); } });
  const media = [{ id: 'a', type: 'image', source: 'camera', path: 'first' }, { id: 'b', type: 'video', source: 'camera', path: 'second' }];
  await assert.rejects(persist(media, () => {}), /保存失败/);
  assert.equal(media[0].saved, true); assert.equal(media[1].saved, undefined);
  await persist(media, () => {});
  assert.deepEqual(attempts, ['first', 'second', 'second']);
  assert.ok(media.every(item => item.saved));
});

test('只读角色不能进入编辑或发布页；越项目路由无数据；成员页不含退出成员', () => {
  setup('owner');
  assert.match(page('schedule', { projectId: 'demo-a' }).data.error, /仅项目管家/);
  assert.match(page('record', { projectId: 'demo-a' }).data.error, /没有本人/);
  assert.equal(page('project', { id: 'demo-b' }).data.project, null);
  assert.equal(page('members', { projectId: 'demo-a' }).data.members.some(item => item.userId === 'exited'), false);
  store.switchAccount('carpenter');
  const project = page('project', { id: 'demo-a' });
  assert.equal(project.data.postOptions.length, 0);
  assert.equal(project.data.records.length, 2);
  store.switchAccount('outsider'); assert.equal(page('index').data.projects.length, 0);
});

test('相机调用只请求 camera；取消保留文本，超时视频拒绝，九照上限', () => {
  setup('electric');
  const record = page('record', { projectId: 'demo-a' }); fillRecord(record);
  record.changeMode(event(1));
  wx.chooseMedia = options => {
    assert.deepEqual(options.sourceType, ['camera']); assert.equal(options.maxDuration, 60);
    options.fail({ errMsg: 'chooseMedia:fail cancel' }); options.complete();
  };
  record.capture(event('', { type: 'image' }));
  assert.equal(record.data.capturing, false); assert.equal(record.data.media.length, 0); assert.equal(modal, null);
  wx.chooseMedia = options => { options.success({ tempFiles: [{ tempFilePath: 'test.mp4', duration: 61 }] }); options.complete(); };
  record.capture(event('', { type: 'video' }));
  assert.match(modal.content, /60 秒/); assert.equal(record.data.media.length, 0);
  record.changeMode(event(0));
  for (let i = 0; i < 10; i++) record.capture(event('', { type: 'image' }));
  assert.equal(record.data.images.length, 9);
});

test('合并后的首页同时保留示例项目和云连接测试；模拟响应校验成功', async () => {
  setup();
  global.getApp = () => ({ globalData: { cloudReady: true, cloudError: '' } });
  wx.cloud = { callFunction: options => {
    assert.equal(options.name, 'connectionCheck');
    assert.equal(options.config.env, 'cloud1-d8gcq5ag39d847723');
    return Promise.resolve({ result: { ok: true, service: 'renovation-connection-check', version: '1.0.0', serverTime: '2026-09-23T10:52:28.108Z' } });
  } };
  const index = page('index');
  assert.deepEqual(index.data.projects.map(project => project.id), ['demo-a', 'demo-completion']);
  assert.equal(index.data.connectionState, 'idle');
  await index.checkConnection();
  assert.equal(index.data.connectionState, 'success');
  assert.equal(index.data.connectionMessage, '云连接成功');
  assert.deepEqual(index.data.projects.map(project => project.id), ['demo-a', 'demo-completion']);
  store.switchAccount('owner');
  index.onShow();
  assert.equal(index.data.account.id, 'owner');
  assert.equal(index.data.connectionState, 'success');
});

test('云 SDK 未就绪时首页不显示连接成功，示例项目仍可试用', async () => {
  setup();
  global.getApp = () => ({ globalData: { cloudReady: false, cloudError: '模拟初始化失败' } });
  const index = page('index');
  await index.checkConnection();
  assert.equal(index.data.connectionState, 'error');
  assert.equal(index.data.connectionMessage, '模拟初始化失败');
  assert.deepEqual(index.data.projects.map(project => project.id), ['demo-a', 'demo-completion']);
});

test('正式版、未知版本和账号信息失败时首页测试入口隐藏且不发起云连接', async () => {
  for (const envVersion of ['release', undefined, 'unknown']) {
    setup();
    global.getApp = () => ({ globalData: { cloudReady: true, cloudError: '' } });
    wx.getAccountInfoSync = () => {
      if (envVersion === undefined) throw new Error('unavailable');
      return { miniProgram: { appId: 'wxfb4db1615ac15531', envVersion } };
    };
    let calls = 0;
    wx.cloud = { callFunction: () => { calls++; return Promise.resolve({ result: { ok: true } }); } };
    const index = page('index');
    assert.equal(index.data.testEntryAllowed, false);
    assert.ok(index.data.testEntryMessage);
    index.openCloudAccess();
    index.openPermissionCheck();
    await index.checkConnection();
    assert.equal(calls, 0);
    assert.equal(index.data.connectionState, 'error');
  }
});

test('错 AppID 时首页测试入口不可用且零云请求', async () => {
  setup();
  global.getApp = () => ({ globalData: { cloudReady: true, cloudError: '' } });
  wx.getAccountInfoSync = () => ({ miniProgram: { appId: 'wrong', envVersion: 'develop' } });
  let calls = 0;
  wx.cloud = { callFunction: () => { calls++; return Promise.resolve({ result: { ok: true } }); } };
  const index = page('index');
  assert.equal(index.data.testEntryAllowed, false);
  index.openCloudAccess();
  index.openPermissionCheck();
  await index.checkConnection();
  assert.equal(calls, 0);
});

test('develop 版本首页仍可发起云连接测试，但隐藏后再次进入变为不可用仍停止请求', async () => {
  setup();
  global.getApp = () => ({ globalData: { cloudReady: true, cloudError: '' } });
  wx.getAccountInfoSync = () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'develop' } });
  wx.cloud = { callFunction: options => {
    assert.equal(options.name, 'connectionCheck');
    return Promise.resolve({ result: { ok: true, service: 'renovation-connection-check', version: '1.0.0', serverTime: '2026-09-23T10:52:28.108Z' } });
  } };
  const index = page('index');
  assert.equal(index.data.testEntryAllowed, true);
  await index.checkConnection();
  assert.equal(index.data.connectionState, 'success');
  // 模拟切换为 release 后再次进入页面
  wx.getAccountInfoSync = () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'release' } });
  let callsAfter = 0;
  wx.cloud = { callFunction: () => { callsAfter++; return Promise.resolve({ result: { ok: true } }); } };
  index.onShow();
  assert.equal(index.data.testEntryAllowed, false);
  await index.checkConnection();
  assert.equal(callsAfter, 0);
});

test('首页导航按钮点击时重新校验环境，release 下零跳转、develop 下正常跳转', () => {
  setup();
  global.getApp = () => ({ globalData: { cloudReady: true, cloudError: '' } });
  wx.getAccountInfoSync = () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'develop' } });
  const index = page('index');
  const navigations = [];
  wx.navigateTo = options => { navigations.push(options); };
  wx.getAccountInfoSync = () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'release' } });
  index.openCloudAccess();
  index.openPermissionCheck();
  assert.equal(navigations.length, 0);
  assert.equal(index.data.testEntryAllowed, false);
  assert.ok(index.data.error);
  wx.getAccountInfoSync = () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'develop' } });
  index.openCloudAccess();
  index.openPermissionCheck();
  assert.equal(navigations.length, 2);
  assert.equal(navigations[0].url, '/pages/access/access');
  assert.equal(navigations[1].url, '/pages/permission-check/permission-check');
});
