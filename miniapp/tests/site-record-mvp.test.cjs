// 现场记录 MVP 本地集成测试：真实 Page 事件 → 真实 site-record-client →
// 现有 memberAccess service + 新增 site-record-service → 内存数据库 + 对象存储边界替身。
// 全部为合成账号/项目/影像，不部署、不调用云函数、不写真实库、不上传真实文件。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { createService, APPID } = require('../cloudfunctions/memberAccess/service');
const backendMedia = require('../cloudfunctions/memberAccess/site-media-service');
const { receiveCorrectionUpload, warrantyReceiptAtWrite } = require('../cloudfunctions/memberAccess/warranty-upload');

const TARGET_ENV = 'cloud1-d8gcq5ag39d847723';

async function archiveFixture({ combined = true } = {}) {
  const { createProjectArchiveRuntime } = require('../local/project-archive.cjs');
  const python = process.env.PROJECT_ARCHIVE_PYTHON || 'python';
  const font = process.env.PROJECT_ARCHIVE_FONT || path.join(process.env.WINDIR || 'C:/Windows', 'Fonts/simhei.ttf');
  const allowed = [], objects = new Map();
  const tracked = { read: 0, build: 0, request: 0, saveCalls: 0, saved: new Map(), received: [] };
  const runtime = createProjectArchiveRuntime({ allowedProjectIds: allowed, python, font,
    readMedia: async ({ projectId, fileID }) => {
      tracked.read++;
      const object = objects.get(fileID);
      return object?.projectId === projectId ? object.content : null;
    } });
  const build = runtime.build;
  runtime.build = async payload => { tracked.build++; return build(payload); };
  const env = setup({ projectArchive: runtime, now: () => new Date('2026-12-02T16:30:00.000Z') });
  const ids = await seed(env, { projectName: '虚构测试·同名档案' });
  const { projectId, managerUserId, ownerUserId, workerUserId } = ids;
  allowed.push(projectId);
  const foreign = await env.call('openid-owner', 'createProject', { name: '虚构测试·同名档案' });
  allowed.push(foreign.projectId);
  const otherUser = (await env.call('openid-foreign', 'identify')).userId;
  const primaryOwner = (await env.call('openid-primary-owner', 'identify')).userId;
  await env.db.collection('projects').doc(foreign.projectId).update({ data: { ownerUserId: otherUser } });
  const rows = env.db.data;
  const completedAt = '2026-12-02T09:00:00.000Z';
  Object.assign(rows.projects[projectId], { status: 'completed', completedAt,
    primaryOwnerUserId: combined ? ownerUserId : primaryOwner });
  const ownerMembership = Object.values(rows.project_members).find(row => row.projectId === projectId && row.userId === ownerUserId);
  Object.assign(ownerMembership, { roles: combined ? ['负责人', '主业主'] : ['负责人'], displayName: '虚构负责人' });
  const add = async (name, row, pid = projectId) => env.db.collection(name).add({ data: { projectId: pid, ...row } });
  await add('project_members', { _id: 'm_' + sha256(projectId + ':' + primaryOwner).slice(0, 40), userId: primaryOwner,
    roles: ['主业主'], status: 'active', displayName: '虚构主业主' });
  const stamp = '2026-12-01T09:10:00.000Z';
  const operator = { role: '管家', userId: managerUserId, label: '历史巡检管家', at: stamp };
  const jpg = execFileSync(python, ['-B', '-c',
    'from PIL import Image; import sys; Image.new("RGB", (32,32), "#49728E").save(sys.stdout.buffer,"JPEG")']);
  const designPdf = execFileSync(python, ['-B', '-c',
    'from pypdf import PdfWriter; import sys; w=PdfWriter(); w.add_blank_page(300,200); w.write(sys.stdout.buffer)']);
  const mp4 = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=32x32:r=5:d=1',
    '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-movflags', '+frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1']);
  const wanted = {};
  async function evidence(id, recordId, mode, type = 'image', extra = {}) {
    const fileID = 'synthetic-object/' + projectId + '/' + id;
    const suffix = Buffer.from(id);
    const marker = Buffer.alloc(8);
    marker.writeUInt32BE(marker.length + suffix.length);
    marker.write('free', 4);
    const content = type === 'image' ? Buffer.concat([jpg, suffix]) : Buffer.concat([mp4, marker, suffix]);
    objects.set(fileID, { projectId, content });
    wanted[id] = sha256(content);
    await add('media_assets', { _id: id, status: 'confirmed', mode, recordId, finalFileID: fileID,
      finalization: { state: 'confirmed' }, mediaType: type, capturedAt: stamp,
      declared: { bytes: content.length, durationSeconds: 5 }, frozen: { sha256: wanted[id] }, ...extra });
    return { id, fileID, mediaType: type, type, source: 'camera', capturedAt: stamp, durationSeconds: 5 };
  }
  const a = await evidence('A', 'sr_archive_01', 'inspection'), b = await evidence('B', 'sr_archive_01', 'inspection');
  const c = await evidence('C', 'sr_archive_01', 'inspection');
  const replacement = await evidence('B-prime', 'sr_archive_01', 'siteRecordCorrection', 'image', { correctionId: 'corr_confirmed' });
  const pending = await evidence('C-proposal', 'sr_archive_01', 'siteRecordCorrection', 'image', { correctionId: 'corr_pending' });
  const site = { kind: 'inspection', date: '2026-12-01', scheduleSnapshot: { stage: '水电隐蔽工程', trade: '水电' },
    note: '=现场录入文字', publishedAt: stamp, authorLabel: '历史巡检管家', authorUserId: managerUserId, actorRole: '管家', location: '厨房' };
  await add('site_records', { ...site, _id: 'sr_archive_01', media: [a, replacement, c], mediaVersion: 1,
    correctionHistoryIds: ['corr_confirmed'], pendingCorrectionId: 'corr_pending', correctionPending: true });
  await add('site_record_corrections', { _id: 'corr_confirmed', recordId: 'sr_archive_01', baseVersion: 0, appliedVersion: 1,
    previous: b, replacement, previousMedia: [a, b, c], reason: '原图角度错误', submitted: operator,
    confirmed: { ...operator, label: '历史复核管家', at: '2026-12-01T10:15:00.000Z' } });
  await add('site_record_corrections', { _id: 'corr_pending', recordId: 'sr_archive_01', baseVersion: 1, previous: c,
    replacement: pending, reason: '待核对补拍角度', submitted: { ...operator, at: '2026-12-01T11:15:00.000Z' } });
  for (let i = 2; i <= 53; i++) {
    const id = 'sr_archive_' + String(i).padStart(2, '0');
    const item = await evidence('work-' + i, id, 'siteRecord', 'video');
    await add('site_records', { ...site, _id: id, kind: 'worker', note: '施工进度第' + i + '条',
      actorRole: '师傅', authorUserId: workerUserId, media: [item] });
  }
  await add('site_records', { ...site, _id: 'sr_foreign', note: '另项目独有文字', media: [] }, foreign.projectId);
  await add('issues', { _id: 'issue_archive', stage: '水电隐蔽工程', title: '开槽位置偏差', location: '厨房',
    version: 4, status: 'closed', reporterUserId: primaryOwner, reporterRole: '主业主', createdAt: stamp,
    originalMedia: [await evidence('issue-photo', 'issue_archive', 'issueReport')] });
  await add('issue_rectifications', { _id: 'round_archive', issueId: 'issue_archive', workerUserId, round: 1, status: 'accepted',
    submission: { note: '移至图纸位置', submittedByUserId: workerUserId, submittedAt: stamp,
      media: [await evidence('round-photo', 'round_archive', 'rectification', 'image', { issueId: 'issue_archive' })] } });
  await add('issue_history', { _id: 'ih_archive', issueId: 'issue_archive', version: 4, action: 'decideRectification',
    afterStatus: 'closed', note: '复核结束', actorLabel: '历史主业主', actorRole: '主业主', actorUserId: primaryOwner, createdAt: stamp });
  const batchMedia = [
    await evidence('batch-photo-1', 'batch_archive', 'materialBatch'),
    await evidence('batch-photo-2', 'batch_archive', 'materialBatch'),
    await evidence('batch-photo-3', 'batch_archive', 'materialBatch'),
    await evidence('batch-video', 'batch_archive', 'materialBatch', 'video')
  ];
  const materialForm = { name: '虚构水管', brand: '合成品牌', spec: '20mm', quantity: '5', unit: '件', date: '2026-12-01', location: '厨房' };
  await add('material_batches', { _id: 'batch_archive', stage: '水电隐蔽工程', version: 2, status: 'confirmed',
    confirmation: { userId: primaryOwner, role: '主业主', at: stamp },
    form: materialForm, media: batchMedia, history: [{ ...operator, version: 1, operation: 'add', form: materialForm, media: batchMedia },
      { version: 2, operation: 'confirm', by: '历史主业主', role: '主业主', userId: primaryOwner, at: stamp, form: materialForm, media: [] }] });
  rows.projects[projectId].completionMaterials.batches.push(
    require('../cloudfunctions/memberAccess/material-batch').summary(rows.material_batches.batch_archive, projectId));
  const stageMedia = [];
  for (let i = 1; i <= 3; i++) stageMedia.push(await evidence('accept-photo-' + i, 'stage_submit', 'stageAcceptance', 'image',
    { stage: '竣工验收与交付' }));
  await add('stage_acceptance_history', { _id: 'stage_submit', stage: '竣工验收与交付', operation: 'submit',
    version: 1, status: 'submitted', userId: managerUserId, role: '管家', createdAt: stamp, media: stageMedia });
  await add('stage_acceptance_history', { _id: 'stage_accepted', stage: '竣工验收与交付', operation: 'accept', note: '复核通过',
    version: 2, status: 'passed', userId: ownerUserId, role: '主业主', createdAt: completedAt, media: [] });
  async function designFile(id, name, format, content, recordId, version, pid = projectId) {
    wanted[id] = sha256(content);
    const chunkId = 'dp_' + sha256(JSON.stringify([id, 0])).slice(0, 40);
    await add('design_files', { _id: id, name, recordId, boundVersion: version, bytes: content.length, next: 1 }, pid);
    await add('design_file_parts', { _id: chunkId, fileId: id, part: 0, base64: content.toString('base64') }, pid);
    return { id, name, format, bytes: content.length };
  }
  const draw1 = await designFile('draw_v1', '同名管线图.dwg', 'dwg', Buffer.from('AC1032-v1-synthetic'), 'design_draw', 1);
  const draw2 = await designFile('draw_v2', '同名管线图.dwg', 'dwg', Buffer.from('AC1032-v2-synthetic'), 'design_draw', 2);
  const pdf = await designFile('pdf_v2', '同名管线图.pdf', 'pdf', designPdf, 'design_draw', 2);
  const render = await designFile('render_v1', '效果图.jpg', 'image', jpg, 'design_render', 1);
  const cover = await designFile('panorama_v1', '封面.jpg', 'image', jpg, 'design_panorama', 1);
  const drawForeign = await designFile('draw_foreign', '同名管线图.dwg', 'dwg', Buffer.from('AC1032-other-project'), 'foreign_draw', 1, foreign.projectId);
  for (const [id, kind, versions] of [['design_draw', 'drawing', [[draw1], [draw2, pdf]]],
    ['design_render', 'render', [[render]]], ['design_panorama', 'panorama', [[cover]]], ['foreign_draw', 'drawing', [[drawForeign]]]]) {
    await add('design_records', { _id: id, id, kind, version: versions.length, history: versions.map((files, i) => ({
      kind, name: kind === 'drawing' ? '同名管线图' : '虚构' + kind, space: '厨房', version: i + 1, files,
      link: kind === 'panorama' ? 'https://synthetic.example/kitchen' : '', actorUserId: ownerUserId, role: '负责人', at: stamp
    })) }, id === 'foreign_draw' ? foreign.projectId : projectId);
  }
  await add('extra_work', { _id: 'extra_archive', id: 'extra_archive', version: 2, status: 'cancelled',
    proposal: { name: '虚构增项', stage: '水电隐蔽工程' }, history: [
      { ...operator, version: 1, operation: 'create', status: 'pending', proposal: { name: '虚构增项', stage: '水电隐蔽工程' }, evidence: [] },
      { ...operator, version: 2, operation: 'cancel', status: 'cancelled', note: '现场需求取消', evidence: [] }] });

  const web = require('../miniprogram/utils/schedule-client');
  const session = require('../miniprogram/utils/schedule-session');
  const proof = { enabled: true, envId: TARGET_ENV, allowedProjectIds: allowed };
  let signedIn = 'openid-owner';
  const appRuntime = { allowedProjectIds: allowed,
    chooseLocalReceiver: async () => ({ filename, content }) => {
      tracked.received.push({ filename, bytes: Buffer.from(content) });
    },
    request: async ({ action, ...body }) => {
      tracked.request++;
      try { return { ok: true, ...await env.call(signedIn, action, body) }; }
      catch (error) { return { ok: false, code: error.code, message: error.message }; }
    } };
  const defaultWx = global.wx;
  const oldGetApp = global.getApp;
  global.getApp = () => ({ projectArchive: appRuntime });
  global.wx = { ...defaultWx, env: { ...defaultWx.env, USER_DATA_PATH: 'synthetic-archive-output' },
    base64ToArrayBuffer: data => Uint8Array.from(Buffer.from(data, 'base64')).buffer, getFileSystemManager() {
    return { mkdir({ success }) { success(); }, writeFile({ filePath, data, encoding, success }) {
      const content = Buffer.from(data, encoding);
      tracked.saveCalls++;
      tracked.saved.set(filePath, tracked.truncateOnSave ? content.subarray(0, 4) : content);
      if (tracked.onSave) tracked.onSave(success);
      else success();
    }, readFileSync: key => Uint8Array.from(tracked.saved.get(key)).buffer, unlink: ({ filePath }) => tracked.saved.delete(filePath) };
  } };
  const requirePage = name => {
    if (name.endsWith('/schedule-session')) return { ensure: () => session.enter(proof), peek: session.peek };
    if (name.endsWith('/schedule-client')) return { checkEntry: id => web.checkEntry(id, proof),
      getScheduleContext: id => web.getScheduleContext(id, proof),
      listSchedules: (id, filters) => web.listSchedules(id, filters, proof) };
    return pageRequire()(name);
  };
  const pageFor = async (openid = 'openid-owner', id = projectId) => {
    signedIn = openid;
    env.setOpenid(openid);
    const page = loadPage('project/project.js', { requirePage });
    page.onLoad({ id, mode: 'business' });
    page.onShow();
    await wait();
    assert.equal(page.data.project?.id, id, page.data.error);
    return page;
  };
  const businessState = () => Object.fromEntries(Object.entries(env.db.data).filter(([key]) => key !== 'project_archive_exports'));
  return { ...ids, env, foreignId: foreign.projectId, primaryOwner, tracked, wanted, objects, python, pageFor, appRuntime,
    completedAt, cleanup() { session.clear(); global.getApp = oldGetApp; global.wx = defaultWx; }, businessState, runtime };
}

test('项目档案导出：负责人从已完工普通项目取得可独立解包的 ZIP', async () => {
  const f = await archiveFixture();
  try {
    const before = clone(f.businessState());
    const page = await f.pageFor();
    assert.equal(page.data.project.status, 'completed');
    assert.equal(page.data.canExportArchive, true);
    await page.exportProjectArchive();
    assert.equal(page.data.archiveError, '');
    assert.equal(page.data.archiveFile.filename, '虚构测试·同名档案+2026-12-03.zip');
    await page.collectProjectArchive();
    assert.equal(page.data.archiveOutcome, '已取件', page.data.archiveError);
    const [{ filename, bytes: zip }] = f.tracked.received;
    assert.equal(filename, page.data.archiveFile.filename);
    assert.equal(sha256(zip), page.data.archiveFile.sha256);
    assert.equal(zip.length, page.data.archiveFile.bytes);
    assert.ok(zip?.length > 1000);
    const result = JSON.parse(execFileSync(f.python, ['-B', path.join(__dirname, 'verify-project-archive.py'),
      JSON.stringify(f.wanted), f.projectId, f.completedAt], { input: zip, encoding: 'utf8' }));
    console.log('项目档案独立核验 ' + JSON.stringify({ ...result, project: f.projectId, foreign: f.foreignId,
      archiveId: page.data.archiveFile.archiveId, bytes: zip.length, zipSha256: sha256(zip) }));
    assert.equal(result.records, 53);
    assert.equal(result.extracted, 83);
    assert.equal(f.tracked.build, 1);
    assert.equal(Object.keys(f.env.db.data.project_archive_exports).length, 1);
    assert.equal(Object.values(f.env.db.data.project_archive_exports)[0].projectId, f.projectId);
    assert.deepEqual(f.businessState(), before);
  } finally { f.cleanup(); }
});

test('项目档案导出：错岗位、错项目、串件和缺件拒绝，修复后页面重试', async () => {
  const f = await archiveFixture({ combined: false });
  try {
    const before = clone(f.businessState());
    for (const [openid, userId] of [['openid-manager', f.managerUserId], ['openid-worker', f.workerUserId], ['openid-primary-owner', f.primaryOwner]]) {
      const page = await f.pageFor(openid);
      assert.equal(page.data.canExportArchive, false);
      await page.exportProjectArchive();
      await assert.rejects(f.env.call(openid, 'exportProjectArchive',
        { projectId: f.projectId, expectedActor: userId }), { code: 'NO_ACCESS' });
    }
    await assert.rejects(f.env.call('openid-owner', 'exportProjectArchive',
      { projectId: f.foreignId, expectedActor: f.ownerUserId }), { code: 'NO_ACCESS' });
    await assert.rejects(f.env.call('openid-owner', 'exportProjectArchive',
      { projectId: f.projectId, expectedActor: f.managerUserId }), { code: 'NO_ACCESS' });
    assert.equal(f.tracked.read, 0);
    assert.equal(f.tracked.request, 0);
    await assert.rejects(createService(f.env.db).execute({ action: 'exportProjectArchive', projectId: f.projectId,
      expectedActor: f.ownerUserId }, { APPID, OPENID: 'openid-owner' }), { code: 'ENTRY_DISABLED' });
    const page = await f.pageFor();
    const collection = f.env.db.collection.bind(f.env.db);
    f.env.db.collection = name => {
      const source = collection(name);
      if (name !== 'site_records') return source;
      return { ...source, where(query) {
        const scan = source.where(query);
        const skip = scan.skip;
        scan.skip = offset => {
          if (offset === 50) scan.get = async () => { throw new Error('synthetic second page timeout'); };
          return skip(offset);
        };
        return scan;
      } };
    };
    await page.exportProjectArchive();
    assert.match(page.data.archiveError, /无法完整读取施工记录/);
    assert.equal(f.tracked.read, 0);
    f.env.db.collection = collection;
    const target = 'synthetic-object/' + f.projectId + '/B';
    const object = f.objects.get(target);
    f.objects.set(target, { ...object, projectId: f.foreignId });
    await page.exportProjectArchive();
    assert.match(page.data.archiveError, /缺少或无法核实必需文件.*已更正.*B\.jpg/);
    f.objects.delete(target);
    await page.exportProjectArchive();
    assert.match(page.data.archiveError, /缺少或无法核实必需文件.*B\.jpg/);
    assert.equal(page.data.archiveFile, null);
    assert.equal(f.tracked.saved.size, 0);
    assert.equal(f.tracked.build, 0);
    assert.equal(Object.keys(f.env.db.data.project_archive_exports || {}).length, 0);
    f.objects.set(target, object);
    await page.exportProjectArchive();
    assert.equal(page.data.archiveError, '');
    assert.equal(f.tracked.saved.size, 1);
    assert.equal(Object.keys(f.env.db.data.project_archive_exports).length, 1);
    assert.deepEqual(f.businessState(), before);
  } finally { f.cleanup(); }
});
const SYNTHETIC_BUCKET = 'synthetic-own-bucket'; // 服务端确定的桶（本地合成）

async function inspectArchive(f, page, expected) {
  const before = f.tracked.received.length;
  await page.exportProjectArchive();
  assert.equal(page.data.archiveError, '');
  await page.collectProjectArchive();
  assert.equal(page.data.archiveOutcome, '已取件', page.data.archiveError);
  assert.equal(f.tracked.received.length, before + 1);
  const { filename, bytes } = f.tracked.received.at(-1);
  assert.equal(filename, page.data.archiveFile.filename);
  const results = execFileSync(f.python, ['-B', path.join(__dirname, 'verify-project-archive.py'),
    JSON.stringify({ inspect: true, ...expected }), f.projectId, f.completedAt], { input: bytes });
  return JSON.parse(results);
}

test('项目档案导出 R1：材料来源、补齐重试和已核实零批次', async () => {
  const f = await archiveFixture();
  try {
    const page = await f.pageFor();
    const db = f.env.db.data, snapshot = db.projects[f.projectId].completionMaterials;
    const batch = db.material_batches.batch_archive;
    const [entry] = snapshot.batches;
    async function refused(message) {
      await page.exportProjectArchive();
      assert.match(page.data.archiveError, message);
      assert.deepEqual([f.tracked.build, f.tracked.saved.size, Object.keys(db.project_archive_exports || {}).length], [0, 0, 0]);
    }
    snapshot.coverage = 'partial';
    await refused(/覆盖不完整/);
    delete db.material_batches.batch_archive;
    await refused(/batch_archive.*详情/);
    snapshot.coverage = 'complete';
    await refused(/batch_archive.*详情/);
    db.material_batches.batch_archive = batch;
    entry.name += '错误';
    await refused(/batch_archive.*不一致/);
    entry.name = batch.form.name;
    snapshot.batches = [];
    await refused(/快照缺少批次 batch_archive/);
    snapshot.batches = [entry];
    assert.equal((await inspectArchive(f, page, { batches: ['batch_archive'] })).extracted, 83);
    snapshot.batches = [];
    delete db.material_batches.batch_archive;
    assert.equal((await inspectArchive(f, page, { batches: [] })).extracted, 75);
    assert.deepEqual([f.tracked.build, f.tracked.saved.size, Object.keys(db.project_archive_exports).length], [2, 2, 2]);
  } finally { f.cleanup(); }
});

test('项目档案导出 R1：截断、等长变化与档案回执核验', async () => {
  const f = await archiveFixture();
  try {
    const page = await f.pageFor();
    const before = clone(f.businessState());
    const request = f.appRuntime.request;
    const body = await request({ action: 'exportProjectArchive', projectId: f.projectId, expectedActor: f.ownerUserId });
    const zip = Buffer.from(body.base64, 'base64');
    const changed = Buffer.from(zip);
    changed[12] ^= 1;
    for (const override of [{ base64: zip.subarray(0, 4).toString('base64') },
      { base64: zip.subarray(0, -1).toString('base64') }, { base64: changed.toString('base64') },
      { base64: changed.toString('base64'), sha256: sha256(changed) }, { archiveId: 'archive_other' }]) {
      f.appRuntime.request = event => event.action === 'exportProjectArchive' ? { ...body, ...override } : request(event);
      await page.exportProjectArchive();
      assert.ok(page.data.archiveError);
      assert.equal(page.data.archiveFile, null);
      assert.equal(f.tracked.saved.size, 0);
    }
    f.appRuntime.request = event => event.action === 'exportProjectArchive' ? body : request(event);
    f.tracked.truncateOnSave = true;
    await page.exportProjectArchive();
    assert.match(page.data.archiveError, /长度或摘要/);
    assert.equal(page.data.archiveFile, null);
    assert.equal(f.tracked.saved.size, 0);
    f.tracked.truncateOnSave = false;
    await page.exportProjectArchive();
    assert.equal(page.data.archiveError, '');
    const file = page.data.archiveFile;
    for (const damaged of [zip.subarray(0, 4), zip.subarray(0, -1), changed]) {
      f.tracked.saved.set(file.filePath, damaged);
      await page.collectProjectArchive();
      assert.match(page.data.archiveError, /长度或摘要/);
      assert.equal(page.data.archiveFile, null);
      assert.equal(f.tracked.received.length, 0);
      f.tracked.saved.set(file.filePath, zip);
      await page.exportProjectArchive();
    }
    await page.collectProjectArchive();
    assert.deepEqual(f.tracked.received, [{ filename: body.filename, bytes: zip }]);
    assert.equal(Object.keys(f.env.db.data.project_archive_exports).length, 1);
    assert.deepEqual(f.businessState(), before);
  } finally { f.cleanup(); }
});

test('项目档案导出 R1：本地取件取消、失败、重试和身份项目切换', async () => {
  const f = await archiveFixture();
  try {
    const page = await f.pageFor();
    const before = clone(f.businessState());
    await page.exportProjectArchive();
    const choose = f.appRuntime.chooseLocalReceiver;
    f.appRuntime.chooseLocalReceiver = async () => null;
    await page.collectProjectArchive();
    assert.match(page.data.archiveOutcome, /已取消/);
    f.appRuntime.chooseLocalReceiver = async () => () => {
      throw Object.assign(new Error('本地接收失败'), { code: 'ARCHIVE_NOT_RECEIVED' });
    };
    await page.collectProjectArchive();
    assert.match(page.data.archiveError, /接收失败/);
    assert.equal(f.tracked.received.length, 0);
    f.appRuntime.chooseLocalReceiver = choose;
    await page.collectProjectArchive();
    assert.equal(page.data.archiveOutcome, '已取件');
    for (const change of [async () => { page.projectId = f.foreignId; }, async () => { await f.pageFor('openid-manager'); }]) {
      page.projectId = f.projectId;
      f.appRuntime.chooseLocalReceiver = async () => { await change(); return choose(); };
      await page.collectProjectArchive();
      assert.equal(f.tracked.received.length, 1);
    }
    assert.deepEqual([f.tracked.build, f.tracked.saved.size, Object.keys(f.env.db.data.project_archive_exports).length], [1, 1, 1]);
    assert.deepEqual(f.businessState(), before);
  } finally { f.cleanup(); }
});

function archiveCounts(f) {
  return [f.tracked.build, f.tracked.saveCalls,
    Object.keys(f.env.db.data.project_archive_exports || {}).length, f.tracked.received.length];
}

function inspectR2Archive(f, expected) {
  const received = f.tracked.received.at(-1);
  return JSON.parse(execFileSync(f.python, ['-B', path.join(__dirname, 'verify-project-archive.py'),
    JSON.stringify({ inspect: true, batches: ['batch_archive'], ...expected }), f.projectId, f.completedAt],
  { input: received.bytes }));
}

test('项目档案导出 R2：材料数量缺失拒绝，补齐当前及历史后逐版开包', async () => {
  const f = await archiveFixture();
  try {
    const page = await f.pageFor();
    const batch = f.env.db.data.material_batches.batch_archive;
    const forms = [batch.form, ...batch.history.map(rev => rev.form)];
    const quantities = forms.map(form => form.quantity);
    forms.forEach(form => { delete form.quantity; });

    await page.exportProjectArchive();
    await page.collectProjectArchive();
    console.log('档案 R2 数量缺失 ' + JSON.stringify(archiveCounts(f)));
    assert.deepEqual(archiveCounts(f), [0, 0, 0, 0]);
    assert.match(page.data.archiveError, /batch_archive.*当前.*数量/);
    forms.forEach((form, index) => { form.quantity = quantities[index]; });
    forms[1].quantity = '0';
    await page.exportProjectArchive();
    assert.match(page.data.archiveError, /batch_archive.*第1版.*数量/);
    forms[1].quantity = '3';
    const unit = forms[1].unit;
    delete forms[1].unit;
    await page.exportProjectArchive();
    assert.match(page.data.archiveError, /batch_archive.*第1版.*单位/);
    assert.deepEqual(archiveCounts(f), [0, 0, 0, 0]);
    assert.equal(page.data.archiveFile, null);
    forms[1].unit = '套';
    assert.equal(unit, '件');
    const before = clone(f.businessState());
    await page.exportProjectArchive();
    await page.collectProjectArchive();
    assert.equal(page.data.archiveOutcome, '已取件', page.data.archiveError);
    assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
    const result = inspectR2Archive(f, { material: [['2', '5', '件'], ['1', '3', '套'], ['2', '5', '件']] });
    assert.equal(result.extracted, 83);
    console.log('档案 R2 数量恢复 ' + JSON.stringify({ counts: archiveCounts(f), ...result }));
    assert.deepEqual(f.businessState(), before);
  } finally { f.cleanup(); }
});

function changePdfZipBit(zip) {
  const { inflateRawSync } = require('node:zlib');
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  const nameLength = zip.readUInt16LE(26);
  assert.equal(zip.toString('utf8', 30, 30 + nameLength), '项目总报告.pdf');
  const start = 30 + nameLength + zip.readUInt16LE(28);
  const end = start + zip.readUInt32LE(18);
  const original = inflateRawSync(zip.subarray(start, end));
  const damaged = Buffer.from(zip);
  for (let index = start + 24; index < end; index += 13) {
    damaged[index] ^= 1;
    try {
      if (!inflateRawSync(damaged.subarray(start, end)).equals(original)) {
        assert.equal(damaged.length, zip.length);
        assert.deepEqual(damaged.subarray(end), zip.subarray(end));
        return damaged;
      }
    } catch { /* Find a bit that changes bytes without making DEFLATE unreadable. */ }
    damaged[index] ^= 1;
  }
  throw new Error('未找到会触发 PDF CRC 校验的一位压缩数据。');
}

test('项目档案导出 R2：生成后 PDF 压缩数据损坏，登记前拒绝并可重试', async () => {
  const f = await archiveFixture();
  try {
    const page = await f.pageFor();
    const before = clone(f.businessState());
    const build = f.runtime.build;
    let damaged;
    f.runtime.build = async payload => {
      damaged = changePdfZipBit(await build(payload));
      return damaged;
    };
    await page.exportProjectArchive();
    await page.collectProjectArchive();
    const failedFile = JSON.parse(execFileSync(f.python, ['-B', '-c',
      'import io,json,sys,zipfile; print(json.dumps(zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())).testzip()))'],
    { input: damaged }));
    assert.equal(failedFile, '项目总报告.pdf');
    console.log('档案 R2 生成损坏 ' + JSON.stringify({ counts: archiveCounts(f), failedFile }));
    assert.deepEqual(archiveCounts(f), [1, 0, 0, 0]);
    assert.match(page.data.archiveError, /无法生成完整档案/);
    assert.equal(page.data.archiveFile, null);

    f.runtime.build = build;
    await page.exportProjectArchive();
    await page.collectProjectArchive();
    assert.equal(page.data.archiveOutcome, '已取件', page.data.archiveError);
    assert.deepEqual(archiveCounts(f), [2, 1, 1, 1]);
    const result = inspectR2Archive(f, {});
    assert.equal(result.extracted, 83);
    assert.deepEqual(f.businessState(), before);
    console.log('档案 R2 生成恢复 ' + JSON.stringify({ counts: archiveCounts(f), ...result }));
  } finally { f.cleanup(); }
});

test('项目档案导出 R2：取件选择期间返回前台，重选领取同一份 ZIP', async () => {
  const f = await archiveFixture();
  try {
    const page = await f.pageFor();
    const before = clone(f.businessState());
    await page.exportProjectArchive();
    const original = page.data.archiveFile;
    const choose = f.appRuntime.chooseLocalReceiver;
    let finish;
    f.appRuntime.chooseLocalReceiver = () => new Promise(resolve => { finish = resolve; });
    const picking = page.collectProjectArchive();
    assert.equal(typeof finish, 'function');
    page.onHide();
    page.onShow();
    await wait();
    finish(await choose());
    await picking;
    console.log('档案 R2 返回前台 ' + JSON.stringify({ counts: archiveCounts(f), shown: page.data.archiveFile?.archiveId || null }));
    assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
    assert.equal(page.data.archiveFile?.archiveId, original.archiveId);
    assert.match(page.data.archiveOutcome, /重新选择/);

    f.appRuntime.chooseLocalReceiver = choose;
    await page.collectProjectArchive();
    assert.equal(page.data.archiveOutcome, '已取件', page.data.archiveError);
    assert.equal(sha256(f.tracked.received[0].bytes), original.sha256);
    assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
    const result = inspectR2Archive(f, {});
    assert.equal(result.extracted, 83);
    assert.deepEqual(f.businessState(), before);
    console.log('档案 R2 原包取件 ' + JSON.stringify({ archiveId: original.archiveId, counts: archiveCounts(f), ...result }));
  } finally { f.cleanup(); }
});

test('项目档案导出 R2：返回前台换人、换项目或负责人资格失效时保留零交付', async () => {
  const rejects = [
    async (f) => { await f.pageFor('openid-manager'); },
    async (f, page) => { page.projectId = f.foreignId; },
    async (f) => {
      await f.env.db.collection('projects').doc(f.projectId).update({ data: { ownerUserId: f.managerUserId } });
    }
  ];
  for (const [index, change] of rejects.entries()) {
    const f = await archiveFixture();
    try {
      const page = await f.pageFor();
      await page.exportProjectArchive();
      assert.ok(page.data.archiveFile);
      let finish;
      const choose = f.appRuntime.chooseLocalReceiver;
      f.appRuntime.chooseLocalReceiver = () => new Promise(resolve => { finish = resolve; });
      const picking = page.collectProjectArchive();
      page.onHide();
      await change(f, page);
      page.onShow();
      await wait();
      finish(await choose());
      await picking;
      assert.equal(page.data.archiveFile, null);
      if (index === 2) assert.match(page.data.archiveError, /无法核实.*导出记录/);
      f.appRuntime.chooseLocalReceiver = choose;
      await page.collectProjectArchive();
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
    } finally { f.cleanup(); }
  }
});

test('项目档案导出 R3：目录有 83 项，尾部声明 82 项时拒绝交付', async t => {
  const f = await archiveFixture();
  try {
    const page = await f.pageFor();
    const before = clone(f.businessState());
    const build = f.runtime.build;
    let altered;
    f.runtime.build = async payload => {
      const original = await build(payload);
      const end = original.length - 22;
      assert.equal(original.readUInt32LE(end), 0x06054b50);
      assert.equal(original.readUInt16LE(end + 10), 83);
      const output = Buffer.from(original);
      output.writeUInt16LE(82, end + 10);
      altered = output;
      return output;
    };
    await page.exportProjectArchive();
    await page.collectProjectArchive();
    const directory = JSON.parse(execFileSync(f.python, ['-B', '-c',
      'import io,json,sys,zipfile; b=sys.stdin.buffer.read(); z=zipfile.ZipFile(io.BytesIO(b)); print(json.dumps([len(z.infolist()), int.from_bytes(b[-12:-10],"little"), z.testzip()]))'],
    { input: altered }));
    assert.deepEqual(directory, [83, 82, null]);
    t.diagnostic(JSON.stringify({ directory, rejected: archiveCounts(f), error: page.data.archiveError }));
    assert.deepEqual(archiveCounts(f), [1, 0, 0, 0]);
    assert.equal(f.tracked.saved.size, 0);
    assert.equal(page.data.archiveFile, null);
    assert.match(page.data.archiveError, /无法生成完整档案/);
    assert.deepEqual(f.businessState(), before);

    f.runtime.build = build;
    await page.exportProjectArchive();
    await page.collectProjectArchive();
    assert.equal(page.data.archiveOutcome, '已取件', page.data.archiveError);
    assert.deepEqual(archiveCounts(f), [2, 1, 1, 1]);
    const [{ filename, bytes }] = f.tracked.received;
    assert.equal(filename, page.data.archiveFile.filename);
    assert.equal(sha256(bytes), page.data.archiveFile.sha256);
    const result = JSON.parse(execFileSync(f.python, ['-B', path.join(__dirname, 'verify-project-archive.py'),
      JSON.stringify(f.wanted), f.projectId, f.completedAt], { input: bytes, encoding: 'utf8' }));
    assert.equal(result.records, 53);
    assert.equal(result.extracted, 83);
    assert.deepEqual(f.businessState(), before);
    t.diagnostic('档案 R3 独立核验 ' + JSON.stringify({ ...result, archiveId: page.data.archiveFile.archiveId,
      filename, sha256: sha256(bytes), counts: archiveCounts(f) }));
  } finally { f.cleanup(); }
});

async function timeoutArchiveReturn(f, page, failures = 1) {
  await page.exportProjectArchive();
  const original = page.data.archiveFile;
  assert.ok(original?.archiveId);
  const choose = f.appRuntime.chooseLocalReceiver, request = f.appRuntime.request;
  const reads = [];
  f.appRuntime.request = async args => {
    if (args.action === 'verifyProjectArchive') {
      reads.push(args);
      if (reads.length <= failures) throw new Error('合成前台回执读取超时');
    }
    return request(args);
  };
  let finish;
  f.appRuntime.chooseLocalReceiver = () => new Promise(resolve => { finish = resolve; });
  const picking = page.collectProjectArchive();
  assert.equal(typeof finish, 'function');
  page.onHide();
  page.onShow();
  await wait();
  assert.match(page.data.archiveError, /超时/);
  assert.equal(page.data.archiveFile, null);
  assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
  let oldDeliveries = 0;
  finish(async () => { oldDeliveries++; });
  await picking;
  assert.equal(oldDeliveries, 0);
  f.appRuntime.chooseLocalReceiver = choose;
  return { original, reads, oldDeliveries: () => oldDeliveries };
}

test('项目档案导出 R3：前台回执超时后核对并重选原 ZIP', async t => {
  const f = await archiveFixture();
  try {
    const page = await f.pageFor();
    const before = clone(f.businessState());
    const { original, reads, oldDeliveries } = await timeoutArchiveReturn(f, page);
    const retryAvailable = page.data.archiveReceiptPending;
    if (typeof page.retryArchiveReceipt === 'function') await page.retryArchiveReceipt();
    else {
      page.onHide();
      page.onShow();
      await wait();
    }
    t.diagnostic(JSON.stringify({ original: original.archiveId, visible: page.data.archiveFile?.archiveId,
      counts: archiveCounts(f), retryAvailable: retryAvailable === true, oldDeliveries: oldDeliveries() }));
    assert.equal(retryAvailable, true);
    assert.deepEqual(page.data.archiveFile, original);
    assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
    assert.equal(page.data.archiveReceiptPending, false);
    await page.collectProjectArchive();
    assert.equal(page.data.archiveOutcome, '已取件', page.data.archiveError);
    assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
    assert.equal(oldDeliveries(), 0);
    assert.equal(reads.length, 3);
    assert.ok(reads.every(read => read.archiveId === original.archiveId &&
      read.projectId === original.projectId && read.expectedActor === original.actorUserId));
    const [{ filename, bytes }] = f.tracked.received;
    assert.equal(filename, original.filename);
    assert.equal(sha256(bytes), original.sha256);
    assert.equal(sha256(f.tracked.saved.get(original.filePath)), original.sha256);
    assert.equal(inspectR2Archive(f, {}).extracted, 83);
    assert.deepEqual(f.businessState(), before);
    t.diagnostic(JSON.stringify({ archiveId: original.archiveId, filename, sha256: original.sha256,
      counts: archiveCounts(f), reads: reads.length, oldDeliveries: oldDeliveries() }));
  } finally { f.cleanup(); }
});

test('项目档案导出 R3：目录边界、条目长度和单卷声明矛盾均拒绝交付', async t => {
  const f = await archiveFixture();
  try {
    const page = await f.pageFor();
    const before = clone(f.businessState());
    const build = f.runtime.build;
    const variants = {
      '目录偏移矛盾': (zip, end) => zip.writeUInt32LE(zip.readUInt32LE(end + 16) + 1, end + 16),
      '条目跨出目录': (zip, end) => zip.writeUInt16LE(0xffff, zip.readUInt32LE(end + 16) + 32),
      '当前卷非零': (zip, end) => zip.writeUInt16LE(1, end + 4),
      '卷内数量不符': (zip, end) => zip.writeUInt16LE(82, end + 8)
    };
    for (const [i, [name, alter]] of Object.entries(variants).entries()) {
      f.runtime.build = async payload => {
        const zip = Buffer.from(await build(payload));
        alter(zip, zip.length - 22);
        return zip;
      };
      await page.exportProjectArchive();
      assert.match(page.data.archiveError, /无法生成完整档案/);
      assert.equal(page.data.archiveFile, null);
      assert.deepEqual(archiveCounts(f), [i + 1, 0, 0, 0]);
      assert.equal(f.tracked.saved.size, 0);
      t.diagnostic(JSON.stringify({ name, counts: archiveCounts(f) }));
    }
    assert.deepEqual(f.businessState(), before);
  } finally { f.cleanup(); }
});

for (const change of ['换账号', '换项目', '失去负责人资格']) {
  test('项目档案导出 R3：前台超时后' + change + '不恢复取件', async t => {
    const f = await archiveFixture();
    try {
      const page = await f.pageFor();
      const { original, reads, oldDeliveries } = await timeoutArchiveReturn(f, page);
      assert.equal(page.data.archiveReceiptPending, true);
      if (change === '换账号') await f.pageFor('openid-manager');
      if (change === '换项目') page.projectId = f.foreignId;
      if (change === '失去负责人资格') {
        await f.env.db.collection('projects').doc(f.projectId).update({ data: { ownerUserId: f.managerUserId } });
      }
      await page.retryArchiveReceipt();
      assert.equal(page.data.archiveFile, null);
      assert.equal(page.data.archiveReceiptPending, false);
      await page.collectProjectArchive();
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
      if (change === '换账号') await f.pageFor();
      if (change === '换项目') page.projectId = f.projectId;
      if (change === '失去负责人资格') {
        assert.match(page.data.archiveError, /无法核实.*导出记录/);
        await f.env.db.collection('projects').doc(f.projectId).update({ data: { ownerUserId: f.ownerUserId } });
      }
      page.onShow();
      await wait();
      assert.equal(page.data.project?.id, f.projectId);
      assert.equal(page.data.canExportArchive, true);
      await page.collectProjectArchive();
      assert.equal(page.data.archiveFile, null);
      assert.equal(page.data.archiveReceiptPending, false);
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
      assert.equal(reads.length, change === '失去负责人资格' ? 2 : 1);
      assert.equal(oldDeliveries(), 0);
      assert.equal(sha256(f.tracked.saved.get(original.filePath)), original.sha256);
      t.diagnostic(JSON.stringify({ change, archiveId: original.archiveId, reads: reads.length, counts: archiveCounts(f) }));
    } finally { f.cleanup(); }
  });
}

for (const scenario of ['已核对后返回前台', '待核对时更改施工日期']) {
  test('项目档案导出 R4：' + scenario + '仍可领取原包', async t => {
    const f = await archiveFixture();
    try {
      const page = await f.pageFor();
      const before = clone(f.businessState());
      const { original, reads, oldDeliveries } = await timeoutArchiveReturn(f, page);
      assert.equal(original.archiveId, 'archive_21');
      assert.equal(page.data.archiveReceiptPending, true);
      if (scenario === '已核对后返回前台') {
        await page.retryArchiveReceipt();
        assert.deepEqual(page.data.archiveFile, original);
        page.onHide();
        page.onShow();
      } else {
        page.changeDate({ detail: { value: '2026-11-30' } });
        assert.equal(page.data.selectedDate, '2026-11-30');
      }
      await wait();
      const stored = f.tracked.saved.get(original.filePath);
      assert.equal(stored.length, original.bytes);
      assert.equal(sha256(stored), original.sha256);
      assert.equal(oldDeliveries(), 0);
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
      t.diagnostic(JSON.stringify({ scenario, original: original.archiveId, shown: page.data.archiveFile?.archiveId || null,
        retry: page.data.archiveReceiptPending, counts: archiveCounts(f), bytes: original.bytes,
        sha256: original.sha256, reads: reads.length, oldDeliveries: oldDeliveries() }));
      assert.deepEqual(page.data.archiveFile, original);
      assert.match(page.data.archiveOutcome, /重新选择/);
      assert.equal(page.data.archiveReceiptPending, false);

      page.setData({ archiveFile: clone(page.data.archiveFile) });
      await page.collectProjectArchive();
      assert.equal(page.data.archiveOutcome, '已取件', page.data.archiveError);
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
      assert.equal(reads.length, scenario === '已核对后返回前台' ? 4 : 3);
      assert.ok(reads.every(read => read.archiveId === original.archiveId && read.projectId === f.projectId &&
        read.expectedActor === f.ownerUserId));
      const [{ filename, bytes }] = f.tracked.received;
      assert.equal(filename, original.filename);
      assert.equal(bytes.length, original.bytes);
      assert.equal(sha256(bytes), original.sha256);
      assert.deepEqual(bytes, stored);
      assert.equal(inspectR2Archive(f, {}).extracted, 83);
      assert.equal(oldDeliveries(), 0);
      page.onHide();
      page.onShow();
      await wait();
      assert.equal(page.data.archiveFile, null);
      assert.equal(page.data.archiveReceiptPending, false);
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
      assert.deepEqual(f.businessState(), before);
      t.diagnostic(JSON.stringify({ scenario, archiveId: original.archiveId, filename, bytes: bytes.length,
        sha256: sha256(bytes), entries: 83, counts: archiveCounts(f) }));
    } finally { f.cleanup(); }
  });
}

test('项目档案导出 R4：连续回执超时仍可沿原号重试', async t => {
  const f = await archiveFixture();
  try {
    const page = await f.pageFor();
    const { original, reads, oldDeliveries } = await timeoutArchiveReturn(f, page, 3);
    page.changeDate({ detail: { value: '2026-11-30' } });
    await wait();
    for (const readCount of [2, 3]) {
      assert.equal(reads.length, readCount);
      assert.match(page.data.archiveError, /超时/);
      assert.equal(page.data.archiveReceiptPending, true);
      assert.equal(page.data.archiveFile, null);
      await page.collectProjectArchive();
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
      await page.retryArchiveReceipt();
    }
    assert.deepEqual(page.data.archiveFile, original);
    assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
    await page.collectProjectArchive();
    assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
    assert.equal(f.tracked.received[0].filename, original.filename);
    assert.equal(f.tracked.received[0].bytes.length, original.bytes);
    assert.equal(sha256(f.tracked.received[0].bytes), original.sha256);
    assert.equal(oldDeliveries(), 0);
    assert.deepEqual(reads.map(read => read.archiveId), Array(5).fill(original.archiveId));
    t.diagnostic(JSON.stringify({ failedReads: 3, reads: reads.length, counts: archiveCounts(f), archiveId: original.archiveId }));
  } finally { f.cleanup(); }
});

for (const change of ['换账号', '换项目', '失去负责人资格', '文件损坏', '页面销毁']) {
  test('项目档案导出 R4：已核对待领取时' + change + '仍隔离原包', async t => {
    const f = await archiveFixture();
    try {
      const page = await f.pageFor();
      await page.exportProjectArchive();
      const original = page.data.archiveFile;
      assert.ok(original?.archiveId);
      const savedBytes = f.tracked.saved.get(original.filePath);
      page.onHide();
      if (change === '换账号') await f.pageFor('openid-manager');
      if (change === '换项目') page.projectId = f.foreignId;
      if (change === '失去负责人资格') {
        await f.env.db.collection('projects').doc(f.projectId).update({ data: { ownerUserId: f.managerUserId } });
      }
      if (change === '文件损坏') {
        const damaged = Buffer.from(savedBytes);
        damaged[12] ^= 1;
        f.tracked.saved.set(original.filePath, damaged);
      }
      if (change === '页面销毁') page.onUnload();
      const next = change === '页面销毁' ? await f.pageFor() : page;
      if (next === page) { page.onShow(); await wait(); }
      if (change === '文件损坏') assert.deepEqual(next.data.archiveFile, original);
      await next.collectProjectArchive();
      if (change === '文件损坏') assert.match(next.data.archiveError, /长度或摘要/);
      if (change === '失去负责人资格') assert.match(next.data.archiveError, /无法核实.*导出记录/);
      assert.equal(next.data.archiveFile, null);
      assert.equal(next.data.archiveReceiptPending, false);
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);

      if (change === '换账号') await f.pageFor();
      if (change === '换项目') page.projectId = f.projectId;
      if (change === '失去负责人资格') {
        await f.env.db.collection('projects').doc(f.projectId).update({ data: { ownerUserId: f.ownerUserId } });
      }
      if (change === '文件损坏') f.tracked.saved.set(original.filePath, savedBytes);
      next.onShow();
      await wait();
      assert.equal(next.data.project?.id, f.projectId);
      assert.equal(next.data.canExportArchive, true);
      assert.equal(next.data.archiveFile, null);
      assert.equal(next.data.archiveReceiptPending, false);
      await next.collectProjectArchive();
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
      assert.equal(sha256(f.tracked.saved.get(original.filePath)), original.sha256);
      t.diagnostic(JSON.stringify({ change, archiveId: original.archiveId, counts: archiveCounts(f) }));
    } finally { f.cleanup(); }
  });
}

test('项目档案导出 R4：旧选择已返回但回执在后台才到仍零交付', async t => {
  const f = await archiveFixture();
  try {
    const page = await f.pageFor();
    await page.exportProjectArchive();
    const original = page.data.archiveFile;
    const request = f.appRuntime.request, choose = f.appRuntime.chooseLocalReceiver;
    let resume;
    let entered;
    const verifying = new Promise(resolve => { entered = resolve; });
    f.appRuntime.request = async args => {
      if (args.action === 'verifyProjectArchive' && !resume) {
        const hold = new Promise(resolve => { resume = resolve; });
        entered();
        await hold;
      }
      return request(args);
    };
    let oldDeliveries = 0;
    f.appRuntime.chooseLocalReceiver = async () => () => { oldDeliveries++; };
    const picking = page.collectProjectArchive();
    await verifying;
    page.onHide();
    resume();
    await picking;
    assert.equal(oldDeliveries, 0);
    assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
    page.onShow();
    await wait();
    assert.deepEqual(page.data.archiveFile, original);
    f.appRuntime.chooseLocalReceiver = choose;
    await page.collectProjectArchive();
    assert.equal(oldDeliveries, 0);
    assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
    assert.equal(sha256(f.tracked.received[0].bytes), original.sha256);
    t.diagnostic(JSON.stringify({ archiveId: original.archiveId, oldDeliveries, counts: archiveCounts(f) }));
  } finally { f.cleanup(); }
});

async function refreshArchivePage(page, trigger) {
  if (trigger === '返回前台') { page.onHide(); page.onShow(); }
  else page.changeDate({ detail: { value: '2026-11-30' } });
  await wait();
}

function holdArchiveSave(f, page) {
  let notify;
  const written = new Promise(resolve => { notify = resolve; });
  f.tracked.onSave = notify;
  const exporting = page.exportProjectArchive();
  return { written, exporting };
}

function assertArchiveBytes(f, receipt) {
  const [{ filename, bytes }] = f.tracked.received;
  assert.equal(filename, receipt.filename);
  assert.equal(bytes.length, receipt.bytes);
  assert.equal(sha256(bytes), receipt.sha256);
  assert.deepEqual(bytes, [...f.tracked.saved.values()][0]);
  assert.equal(inspectR2Archive(f, {}).extracted, 83);
}

for (const trigger of ['返回前台', '更改施工日期']) {
  test('项目档案导出 R5：保存通知迟到后' + trigger, async t => {
    const f = await archiveFixture();
    try {
      const page = await f.pageFor(), before = clone(f.businessState());
      const { written, exporting } = holdArchiveSave(f, page);
      const success = await written;
      const receipt = f.env.db.data.project_archive_exports.archive_21;
      assert.equal(receipt.archiveId, 'archive_21');
      assert.equal(sha256([...f.tracked.saved.values()][0]), receipt.sha256);
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
      await refreshArchivePage(page, trigger);
      const requestCount = f.tracked.request;
      success();
      await exporting;
      t.diagnostic(JSON.stringify({ trigger, count: archiveCounts(f), receipt: receipt.archiveId, visible: page.data.archiveFile?.archiveId }));
      assert.equal(f.tracked.request, requestCount + 1);
      for (const key of ['archiveId', 'filename', 'bytes', 'sha256']) assert.equal(page.data.archiveFile?.[key], receipt[key]);
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
      await page.collectProjectArchive();
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
      assertArchiveBytes(f, receipt);
      assert.deepEqual(f.businessState(), before);
      t.diagnostic(JSON.stringify({ trigger, archiveId: receipt.archiveId, filename: receipt.filename, bytes: receipt.bytes,
        sha256: receipt.sha256, extracted: 83, counts: archiveCounts(f) }));
    } finally { f.cleanup(); }
  });

  test('项目档案导出 R5：收件通知迟到后' + trigger, async t => {
    const f = await archiveFixture();
    try {
      const page = await f.pageFor();
      await page.exportProjectArchive();
      const original = page.data.archiveFile;
      const choose = f.appRuntime.chooseLocalReceiver;
      let notify;
      const received = new Promise(resolve => { notify = resolve; });
      f.appRuntime.chooseLocalReceiver = async () => {
        const receive = await choose();
        return async file => {
          await receive(file);
          await new Promise(resolve => { notify(resolve); });
        };
      };
      const picking = page.collectProjectArchive();
      const success = await received;
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
      await refreshArchivePage(page, trigger);
      const waiting = page.data.archiveCollectDisabled === true;
      f.appRuntime.chooseLocalReceiver = choose;
      if (waiting) await page.collectProjectArchive();
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
      success();
      await picking;
      const outcome = page.data.archiveOutcome;
      await page.collectProjectArchive();
      t.diagnostic(JSON.stringify({ trigger, waiting, outcome, counts: archiveCounts(f), archiveId: original.archiveId,
        filename: original.filename, bytes: original.bytes, sha256: original.sha256 }));
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
      assert.equal(waiting, true);
      assert.ok(!page.data.archiveFile || outcome === '已取件');
      assertArchiveBytes(f, original);
    } finally { f.cleanup(); }
  });
}

for (const change of ['新导出', '换账号', '换项目', '失去负责人资格', '页面销毁']) {
  test('项目档案导出 R5：保存迟到遇到' + change + '不恢复旧入口', async t => {
    const f = await archiveFixture();
    try {
      const page = await f.pageFor();
      const { written, exporting } = holdArchiveSave(f, page);
      const success = await written;
      f.tracked.onSave = null;
      if (change === '换账号') await f.pageFor('openid-manager');
      if (change === '换项目') page.projectId = f.foreignId;
      if (change === '失去负责人资格') {
        await f.env.db.collection('projects').doc(f.projectId).update({ data: { ownerUserId: f.managerUserId } });
      }
      if (change === '页面销毁') page.onUnload();
      const next = change === '页面销毁' ? await f.pageFor() : page;
      if (next === page) await refreshArchivePage(page, '返回前台');
      if (change === '新导出') await page.exportProjectArchive();
      success();
      await exporting;
      if (change === '新导出') assert.equal(page.data.archiveFile?.archiveId, 'archive_22');
      else {
        assert.equal(next.data.archiveFile, null);
        assert.equal(next.data.archiveReceiptPending, false);
        await next.collectProjectArchive();
      }
      assert.deepEqual(archiveCounts(f), change === '新导出' ? [2, 2, 2, 0] : [1, 1, 1, 0]);
      t.diagnostic(JSON.stringify({ change, visible: next.data.archiveFile?.archiveId || null, counts: archiveCounts(f) }));
    } finally { f.cleanup(); }
  });
}

test('项目档案导出 R5：刷新期间接收明确失败后仍可重试原包', async t => {
  const f = await archiveFixture();
  try {
    const page = await f.pageFor();
    await page.exportProjectArchive();
    const original = page.data.archiveFile;
    const choose = f.appRuntime.chooseLocalReceiver;
    let notify;
    const receiving = new Promise(resolve => { notify = resolve; });
    f.appRuntime.chooseLocalReceiver = async () => () => new Promise((_, reject) => { notify(reject); });
    const picking = page.collectProjectArchive();
    const fail = await receiving;
    await refreshArchivePage(page, '更改施工日期');
    assert.equal(page.data.archiveCollectDisabled, true);
    fail(Object.assign(new Error('合成本地接收明确失败'), { code: 'ARCHIVE_NOT_RECEIVED' }));
    await picking;
    assert.match(page.data.archiveError, /明确失败/);
    assert.equal(page.data.archiveCollectDisabled, false);
    assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
    f.appRuntime.chooseLocalReceiver = choose;
    await page.collectProjectArchive();
    assertArchiveBytes(f, original);
    assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
    t.diagnostic(JSON.stringify({ archiveId: original.archiveId, counts: archiveCounts(f) }));
  } finally { f.cleanup(); }
});

for (const trigger of ['返回前台', '更改施工日期']) {
  test('项目档案导出 R7：接收端按交付时独立记录核对 · ' + trigger, async t => {
    const f = await archiveFixture();
    try {
      const page = await f.pageFor();
      const before = clone(f.businessState());
      await page.exportProjectArchive();
      const original = page.data.archiveFile;
      const choose = f.appRuntime.chooseLocalReceiver;
      let notify;
      const received = new Promise(resolve => { notify = resolve; });
      let proof = 'unknown', checks = 0;
      let recorded;
      f.appRuntime.chooseLocalReceiver = async () => {
        const receive = await choose();
        const selected = async ({ archiveId, filename, content }) => {
          const bytes = Buffer.from(content);
          await receive({ filename, content });
          recorded = { status: 'received', archiveId, filename, bytes: bytes.length, sha256: sha256(bytes) };
          await new Promise((_, reject) => { notify(reject); });
        };
        selected.checkReceipt = async () => {
          checks++;
          if (proof === 'unknown') return { status: 'unknown' };
          if (proof === 'wrongDigest') return { ...recorded, sha256: '0'.repeat(64) };
          if (proof === 'wrongId') return { ...recorded, archiveId: 'archive_other' };
          if (proof === 'missingId') return { ...recorded, archiveId: undefined };
          return recorded;
        };
        return selected;
      };
      const collecting = page.collectProjectArchive();
      const timeout = await received;
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
      await refreshArchivePage(page, trigger);
      timeout(new Error('等待收件通知超时'));
      await collecting;
      const outcome = page.data.archiveOutcome;
      f.appRuntime.chooseLocalReceiver = choose;
      await page.collectProjectArchive();
      t.diagnostic(JSON.stringify({ trigger, outcome, counts: archiveCounts(f),
        hashes: f.tracked.received.map(item => sha256(item.bytes)) }));
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
      assert.equal(page.data.archiveFile?.archiveId, original.archiveId);
      assert.equal(page.data.archiveCollectDisabled, true);
      assert.match(outcome, /收件结果待核实/);
      for (const status of ['unknown', 'wrongDigest', 'wrongId', 'missingId']) {
        proof = status;
        await page.checkArchiveDelivery();
        assert.equal(page.data.archiveFile?.archiveId, original.archiveId);
        assert.match(page.data.archiveOutcome, /收件结果待核实/);
        assert.equal(page.data.archiveCollectDisabled, true);
        await page.collectProjectArchive();
        assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
      }
      await refreshArchivePage(page, trigger);
      assert.equal(page.data.archiveFile?.archiveId, original.archiveId);
      assert.match(page.data.archiveOutcome, /收件结果待核实/);
      proof = 'received';
      await page.checkArchiveDelivery();
      assert.equal(checks, 5);
      t.diagnostic(JSON.stringify({ trigger, recorded, outcome: page.data.archiveOutcome, counts: archiveCounts(f) }));
      assert.equal(page.data.archiveOutcome, '已取件');
      assert.deepEqual(recorded, { status: 'received', archiveId: original.archiveId, filename: original.filename,
        bytes: original.bytes, sha256: original.sha256 });
      await page.collectProjectArchive();
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 1]);
      assertArchiveBytes(f, original);
      assert.deepEqual(f.businessState(), before);
      t.diagnostic(JSON.stringify({ trigger, archiveId: original.archiveId, filename: original.filename,
        bytes: original.bytes, sha256: original.sha256, counts: archiveCounts(f) }));
    } finally { f.cleanup(); }
  });
}

for (const canProve of [true, false]) {
  test('项目档案导出 R6：' + (canProve ? '证实未收件可重试' : '没有接收端核对能力仍保留原号'), async t => {
    const f = await archiveFixture();
    try {
      const page = await f.pageFor();
      await page.exportProjectArchive();
      const original = page.data.archiveFile;
      const choose = f.appRuntime.chooseLocalReceiver;
      f.appRuntime.chooseLocalReceiver = async () => null;
      await page.collectProjectArchive();
      assert.match(page.data.archiveOutcome, /已取消/);
      let failedAttempt;
      const failedReceive = async ({ archiveId, filename, content }) => {
        const bytes = Buffer.from(content);
        failedAttempt = { archiveId, filename, bytes: bytes.length, sha256: sha256(bytes), status: 'notReceived' };
        throw new Error('接收结果暂时未知');
      };
      if (canProve) failedReceive.checkReceipt = async () => {
        assert.equal(f.tracked.received.length, 0);
        return failedAttempt;
      };
      f.appRuntime.chooseLocalReceiver = async () => failedReceive;
      await page.collectProjectArchive();
      assert.equal(page.data.archiveCollectDisabled, true);
      assert.match(page.data.archiveOutcome, /收件结果待核实/);
      assert.deepEqual(archiveCounts(f), [1, 1, 1, 0]);
      f.appRuntime.chooseLocalReceiver = choose;
      await page.checkArchiveDelivery();
      await page.collectProjectArchive();
      assert.equal(page.data.archiveFile?.archiveId, original.archiveId);
      assert.deepEqual(archiveCounts(f), [1, 1, 1, canProve ? 1 : 0]);
      if (canProve) assertArchiveBytes(f, original);
      else assert.match(page.data.archiveOutcome, /收件结果待核实/);
      t.diagnostic(JSON.stringify({ canProve, counts: archiveCounts(f), archiveId: original.archiveId }));
    } finally { f.cleanup(); }
  });
}

test('项目档案导出 R1：普通服务写入问题依据及三版报价后逐版解包', async () => {
  const f = await archiveFixture();
  try {
    const { projectId } = f;
    const project = f.env.db.data.projects[projectId];
    Object.assign(project, { status: 'active', issueWriteMode: 'ready', issueSchemaVersion: 1, issueEpoch: 0 });
    const call = (who, action, body) => f.env.call(who, action, { projectId, ...body });
    const { issueId } = await call('openid-worker', 'reportIssue', { requestId: 'archive-r1-report', title: '检查管线',
      location: '厨房', description: '核对管线与定位图。' });
    const basis = '依据 A-03 原图，复尺 120 毫米。';
    await call('openid-manager', 'reviewIssue', { issueId, expectedVersion: 1, requestId: 'archive-r1-check',
      outcome: 'no_fix', note: '复核通过', basis });
    const quotes = [['原版位置', '木工施工', 15000, 1], ['原版位置', '木工施工', 15000, 1], ['新版位置', '安装与收口', 25000, 2]];
    let extraId;
    for (const [index, operation] of ['add', 'approve', 'revise'].entries()) {
      const approving = operation === 'approve';
      const who = approving ? 'openid-owner' : 'openid-manager';
      const event = { requestId: 'archive-r1-' + operation, expectedVersion: index, extraId,
        expectedActor: approving ? f.ownerUserId : f.managerUserId, operation };
      if (!approving) {
        const [name, stage] = quotes[index];
        event.form = { name, stage, trade: '水电', location: '厨房', reason: '增加插座', content: '移位',
          delayDays: index + 1, material: index ? '200' : '100', labor: '50' };
        const content = Buffer.from(name);
        const file = await call(who, 'putExtraDocument', { ...event, clientKey: 'quote', part: 0, bytes: content.length,
          name: '同名报价.txt', base64: content.toString('base64') });
        event.evidenceIds = [file.documentId];
      }
      const result = await call(who, 'saveExtraWork', event);
      assert.equal(result.version, index + 1);
      extraId = result.extraId;
    }
    f.env.db.data.projects[projectId].status = 'completed';
    const page = await f.pageFor();
    const before = clone(f.businessState());
    assert.equal((await inspectArchive(f, page, { issue: issueId, basis, extra: extraId, quotes, batches: ['batch_archive'] })).extracted, 85);
    assert.deepEqual(f.businessState(), before);
    assert.equal(Object.keys(f.env.db.data.project_archive_exports).length, 1);
  } finally { f.cleanup(); }
});
const DRAFT_KEY = 'site.record.draft.v1';
const NOW = new Date('2026-11-04T02:00:00.000Z'); // 北京时间 2026-11-04 10:00
const TODAY = '2026-11-04';
const EXPORT_IMAGE_BYTES = 1800;   // 原生 Canvas 导出后的照片字节数（合成替身）
const EXPORT_VIDEO_BYTES = 3600;   // 官方 compressVideo 导出后的视频字节数
// 合成「固定检测程序」字节：仅本地替身，让真实 probe 的启动前普通文件/大小/摘要核对可执行。
// 不是真实 FFprobe，不证明锁定二进制的任何能力。
const PROBE_BINARY = Buffer.from('synthetic-fixed-binary');
const clone = value => JSON.parse(JSON.stringify(value));
const crypto = require('node:crypto');
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
// 真实 wx-server-sdk@3.0.1 的 db.command.set(value) 形状（R5 已核实）：
// 整字段赋值命令，由 UpdateSerializer 编码为 {$set:{字段:值}}；普通 JS 对象会被
// 扁平成「字段.子字段」路径，在 null 上创建子字段失败。测试模型只对
// media_assets.finalization 启用这一严格语义，不用宽松展开掩盖写入失败。
const isSetFieldCommand = value => !!value && typeof value === 'object' &&
  value.operator === 'set' && Array.isArray(value.operands) && value.operands.length === 1;
const sdkSetField = value => ({ operator: 'set', operands: [value], syntheticSubstitute: true });

class MemoryDb {
  constructor(data = {}, inTransaction = false) {
    this.data = data; this.inTransaction = inTransaction;
    this.updates = [];
    this.versions = new Map();
    this.touched = new Set();
    this.beforeWork = null;
  }
  collection(name) {
    if (!this.data[name]) this.data[name] = {};
    const values = this.data[name];
    const owner = this;
    const buildQuery = query => {
      let list = Object.values(values).filter(row =>
        Object.entries(query).every(([key, value]) => row[key] === value)).map(clone);
      let orderBy = []; let limit = 100; let skip = 0;
      const chain = {
        orderBy: (field, direction = 'asc') => { orderBy.push({ field, direction }); return chain; },
        limit: n => { limit = n; return chain; },
        skip: n => { skip = n; return chain; },
        get: async () => {
          if (orderBy.length) list.sort((a, b) => {
            for (const o of orderBy) {
              const va = a[o.field]; const vb = b[o.field];
              if (va === undefined && vb === undefined) continue;
              if (va === undefined) return o.direction === 'desc' ? 1 : -1;
              if (vb === undefined) return o.direction === 'desc' ? -1 : 1;
              if (va < vb) return o.direction === 'desc' ? 1 : -1;
              if (va > vb) return o.direction === 'desc' ? -1 : 1;
            }
            return 0;
          });
          return { data: list.slice(skip).slice(0, typeof limit === 'number' ? limit : undefined) };
        }
      };
      return chain;
    };
    return {
      doc: key => ({
        get: async () => ({ data: values[key] ? [clone(values[key])] : [] }),
        update: async ({ data }) => {
          if (!values[key]) throw new Error('missing document');
          const patch = { ...clone(data) };
          // 通用整字段赋值：真实 SDK 的 command.set 会在编码阶段整字段替换；
          // 整改轮次的 submission / decision 首次写入是 null → 对象，普通对象会失败。
          for (const [field, value] of Object.entries(patch)) {
            if (isSetFieldCommand(value) &&
                !(name === 'media_assets' && field === 'finalization')) {
              patch[field] = clone(value.operands[0]); continue;
            }
            if (name === 'issue_rectifications' && (field === 'submission' || field === 'decision') &&
                (values[key][field] === null || values[key][field] === undefined) &&
                value && typeof value === 'object' && !Array.isArray(value)) {
              throw new Error(`Cannot create field '${Object.keys(value)[0]}' in element {${field}: null}`);
            }
          }
          if (name === 'media_assets' && Object.prototype.hasOwnProperty.call(patch, 'finalization')) {
            const current = values[key].finalization;
            if (isSetFieldCommand(patch.finalization)) {
              patch.finalization = clone(patch.finalization.operands[0]);
            } else if (current === null && patch.finalization && typeof patch.finalization === 'object' &&
              Object.prototype.toString.call(patch.finalization) === '[object Object]') {
              throw new Error("Cannot create field 'state' in element {finalization: null}");
            }
          }
          values[key] = { ...values[key], ...patch };
          owner.touched.add(name + '/' + key);
          owner.versions.set(name + '/' + key, (owner.versions.get(name + '/' + key) || 0) + 1);
          return { updated: 1 };
        },
        remove: async () => { delete values[key]; }
      }),
      where: query => buildQuery(query),
      add: async ({ data }) => {
        if (values[data._id]) throw new Error('duplicate document');
        values[data._id] = clone(data);
        owner.touched.add(name + '/' + data._id);
        owner.versions.set(name + '/' + data._id, (owner.versions.get(name + '/' + data._id) || 0) + 1);
        return { _id: data._id };
      }
    };
  }
  async runTransaction(work) {
    // 有限事务边界交错点：让两个事务都从同一快照开始，冲突在提交阶段判定，
    // 不用「整个处理器串行队列」替代真实数据库文档级冲突。
    if (this.beforeWork) await this.beforeWork();
    const baseOriginal = new Map(this.versions);
    const working = new MemoryDb(clone(this.data), true);
    working.versions = new Map(baseOriginal);
    const result = await work(working);
    for (const key of working.touched) {
      if ((this.versions.get(key) || 0) !== (baseOriginal.get(key) || 0)) {
        throw Object.assign(new Error('DOCUMENT_CONFLICT'), { code: 'DOCUMENT_CONFLICT' });
      }
    }
    this.data = working.data;
    this.versions = working.versions;
    return result;
  }
}

// 对象存储边界替身：只模拟「服务端签发的一次性路径」「对象存在/归属/大小/时长」
// 「短期链接」。明确不是平台实现，也不证明真机压缩或私有权限已配置。
// 对象存储「边界替身」：显式声明它具备服务端所需的全部可信事实能力。
// 这只是本地合成能力，不是平台实现；真实 createCloudStorageAdapter 的能力声明全为 false，
// R1 反例把「替身成功」与「真实适配器缺能力拒绝」分别验证，不把替身能力外推为平台能力。
class MemoryStorage {
  constructor() {
    this.objects = new Map();
    this.uploadCalls = [];
    this.tempCalls = [];
    this.failUploadAt = -1;
    this.forceOwnerOpenid = null;
    this.versionCounter = 0;
  }
  capabilities() {
    // 与真实 createCloudStorageAdapter 一致：九项能力全 false，不把能力填 true 绕过。
    return { objectExists: false, ownerVerified: false, bytes: false, contentType: false,
      duration: false, objectVersion: false, contentHash: false,
      overwriteGuard: false, sourceProvenance: false, syntheticSubstitute: true };
  }
  async upload({ cloudPath, filePath, openid, declared, contentByte = 0x41, correctionReceipt }) {
    const index = this.uploadCalls.length;
    this.uploadCalls.push({ cloudPath, filePath, openid, declared });
    if (index === this.failUploadAt) throw Object.assign(new Error('upload timeout'), { code: 'TIMEOUT' });
    // 同路径覆盖写在替身层被拒绝；真实平台是否具备该保障仍未核实。
    if (this.objects.has(cloudPath)) throw new Error('OBJECT_ALREADY_EXISTS');
    const version = `v${++this.versionCounter}`;
    this.objects.set(cloudPath, {
      bytes: declared.bytes, contentType: declared.contentType,
      openid: this.forceOwnerOpenid || openid,
      durationSeconds: declared.durationSeconds, filePath,
      objectVersion: version, contentHash: `h${this.versionCounter}-${declared.bytes}`, contentByte,
      ...(correctionReceipt ? { correctionReceipt } : {})
    });
    return { fileID: `cloud://${TARGET_ENV}.${SYNTHETIC_BUCKET}/${cloudPath}` };
  }
  async headObject({ fileID }) {
    const rest = String(fileID).replace(/^cloud:\/\//, '');
    const slash = rest.indexOf('/');
    const env = slash > 0 ? rest.slice(0, slash) : '';
    const cloudPath = slash > 0 ? rest.slice(slash + 1) : '';
    const object = this.objects.get(cloudPath);
    if (!object) return { exists: false, factsAvailable: false };
    return {
      exists: true, factsAvailable: true, openid: object.openid,
      bytes: object.bytes, contentType: object.contentType,
      durationSeconds: object.durationSeconds,
      objectVersion: object.objectVersion, contentHash: object.contentHash,
      source: { env, bucket: '', cloudPath }
    };
  }
  // 用于「确认后对象内容变化」反例：改变版本与内容指纹。
  replaceObject(cloudPath, patch = {}) {
    const object = this.objects.get(cloudPath);
    if (!object) return false;
    Object.assign(object, patch);
    object.objectVersion = `v${++this.versionCounter}-changed`;
    object.contentHash = `h${this.versionCounter}-changed`;
    return true;
  }
  async createTempURL({ fileID, maxAgeSeconds }) {
    this.tempCalls.push({ fileID, maxAgeSeconds });
    const cloudPath = String(fileID).replace(/^cloud:\/\/[^/]+\//, '');
    if (!this.objects.has(cloudPath)) throw new Error('object missing');
    return { url: `https://synthetic-private.local/${cloudPath}?token=synthetic`,
      maxAgeSeconds };
  }
}

// 媒体固化外部边界的合成替身：readTemp/detect/writeFinal/readBack 全部在内存完成，
// 明确不是平台实现，也不证明规则归属/HTTPS 主机/图片参数已配置。
// 关键点：readTemp 返回一次性字节快照，writeFinal 只消费这份 bytes，
// 即使临时路径随后被改成别的内容，正式候选仍是检测时的同一份（检测A上传A）。
class MemoryMediaBoundaries {
  constructor(storage, config) {
    this.storage = storage;
    this.config = config;
    this.readTempCalls = [];
    this.detectCalls = [];
    this.writeFinalCalls = [];
    this.readBackCalls = [];
    this.dropWriteOnce = false;
    this.failWriteOnce = false;
    this.readBackMismatchOnce = false;
    this.detectFailOnce = false;
    this.closeUnknownOnce = false;
    this.readBackMissingOnce = false;
    this.detectVerdictOverride = null;
    this.detectDurationOverride = null;
    this.detectFormatOverride = null;
    this.detectWidth = null;
    this.detectHeight = null;
    this.readTempOverride = null;
  }
  async readTemp({ fileID, cloudPath }) {
    this.readTempCalls.push({ fileID, cloudPath });
    if (this.readTempOverride) {
      const value = this.readTempOverride; this.readTempOverride = null; return value;
    }
    const head = await this.storage.headObject({ fileID });
    if (!head || head.factsAvailable !== true || head.exists !== true) {
      return { factsAvailable: false, exists: false, ...(cloudPath.includes('/muc_') ? {
        missingObject: { env: this.config.envId, bucket: this.config.bucket, cloudPath }
      } : {}) };
    }
    const item = this.storage.objects.get(cloudPath);
    const bytes = Buffer.alloc(head.bytes, item?.contentByte ?? 0x41);
    // 真实 HTTPS 边界只提供实际字节与长度/摘要；物理创建者、MIME、版本不由链接自报。
    return { bytes, length: head.bytes, sha256: sha256(bytes),
      factsAvailable: true, exists: true, source: head.source, correctionReceipt: item?.correctionReceipt };
  }
  async detect({ bytes, mediaType, declared }) {
    this.detectCalls.push({ bytes: bytes.length, mediaType, declared });
    if (this.closeUnknownOnce) {
      this.closeUnknownOnce = false;
      return { verdict: 'unknown', closeUnknown: true, cleanup: 'NOT_ATTEMPTED_CLOSE_UNKNOWN' };
    }
    if (this.detectFailOnce) {
      this.detectFailOnce = false;
      return { verdict: 'fail', cleanup: 'CONFIRMED' };
    }
    // 检测收尾事实由真实 probe 提供；合成边界也必须如实给出，不能替产品补造成功。
    if (this.detectVerdictOverride) {
      return { cleanup: 'CONFIRMED', ...this.detectVerdictOverride };
    }
    const duration = this.detectDurationOverride === null
      ? declared.durationSeconds : this.detectDurationOverride;
    this.detectDurationOverride = null;
    const format = this.detectFormatOverride || (mediaType === 'video'
      ? this.config.allowedFormatNames[0] : this.config.imageFormatName);
    this.detectFormatOverride = null;
    // 2026-11-11：参数摘要按本次媒体类型对应的固定参数计算（与产品 probe 同一算法），
    // 不拿视频摘要给图片背书；图片测量形状改为实际 format/codecName/宽高，不补 videoStreams。
    const args = mediaType === 'image' ? this.config.imageProbeArgs : this.config.probeArgs;
    const measured = mediaType === 'image'
      ? { mediaType: 'image', format, codecName: this.config.imageCodecName,
        width: this.detectWidth || 1920, height: this.detectHeight || 1080,
        pixels: (this.detectWidth || 1920) * (this.detectHeight || 1080) }
      : { format, videoStreams: 1, durationSeconds: duration };
    return { verdict: 'pass', cleanup: 'CONFIRMED',
      toolSha256: this.config.probeBinarySha256,
      argsSha256: sha256(Buffer.from(args.join(' '))),
      measured };
  }
  async writeFinal({ cloudPath, attemptId, bytes, contentType, declared, ownerOpenid }) {
    this.writeFinalCalls.push({ cloudPath, attemptId, bytes: bytes.length, digest: sha256(bytes) });
    if (this.dropWriteOnce) { this.dropWriteOnce = false; throw new Error('synthetic write timeout'); }
    if (this.failWriteOnce) { this.failWriteOnce = false; throw new Error('synthetic write failed'); }
    const fileID = `cloud://${this.config.envId}.${this.config.bucket}/${cloudPath}`;
    const objectVersion = `final:${attemptId}`;
    this.storage.objects.set(cloudPath, {
      bytes: bytes.length, contentType, openid: ownerOpenid,
      durationSeconds: declared.durationSeconds, filePath: 'final',
      objectVersion, contentHash: sha256(bytes), finalBytes: bytes
    });
    return { fileID, objectVersion };
  }
  async readBack({ fileID, cloudPath }) {
    this.readBackCalls.push({ fileID, cloudPath });
    if (this.readBackMissingOnce) {
      this.readBackMissingOnce = false;
      return { bytes: null, length: 0, sha256: '' };
    }
    const object = this.storage.objects.get(cloudPath);
    if (!object || !object.finalBytes) return { bytes: null, length: 0, sha256: '' };
    const bytes = object.finalBytes;
    if (this.readBackMismatchOnce) {
      this.readBackMismatchOnce = false;
      const wrong = Buffer.alloc(bytes.length, 0x42);
      return { bytes: wrong, length: wrong.length, sha256: sha256(wrong) };
    }
    return { bytes, length: bytes.length, sha256: sha256(bytes) };
  }
}

function resetModules() {
  for (const id of ['../miniprogram/config/site-record-proof',
    '../miniprogram/utils/site-record-client', '../miniprogram/utils/site-media',
    '../miniprogram/utils/site-record-draft', '../miniprogram/utils/site-record-correction-cloud', '../miniprogram/utils/env-gate']) {
    delete require.cache[require.resolve(id)];
  }
}

function installSiteProof(ids) {
  const p = require.resolve('../miniprogram/config/site-record-proof');
  require.cache[p] = { id: p, filename: p, loaded: true,
    exports: { enabled: true, appId: 'wxfb4db1615ac15531', envId: TARGET_ENV,
      allowedVersions: ['develop', 'trial'], allowedProjectIds: ids,
      description: '合成现场记录入口' } };
}

// 原生契约：wx.showModal 的 confirmText / cancelText 最多 4 个字符
// （微信官方 api-typings ShowModalOption 定义）。替身只记录违规参数、不改写产品流程——
// 超限是否导致真机无反应仍属推断，这里只保证「传给原生的参数合法」可被检查到。
const MODAL_TEXT_MAX = 4;
function modalTextError(args) {
  const value = args || {};
  for (const field of ['confirmText', 'cancelText']) {
    const text = value[field];
    if (text === undefined) continue;
    if (typeof text !== 'string') return field + ' 必须为字符串';
    if ([...text].length > MODAL_TEXT_MAX) {
      return field + ' 超过 ' + MODAL_TEXT_MAX + ' 个字符：' + text + '（' + [...text].length + '字）';
    }
  }
  return '';
}

// 文件系统替身用平台形状的「不存在」错误：真实 accessSync 对已删临时文件返回
// accessSync:fail no such file or directory。页面据此区分「确认缺失」与「暂时查不到」。
function missingFileError() {
  const error = new Error('accessSync:fail no such file or directory');
  error.errMsg = 'accessSync:fail no such file or directory';
  return error;
}

function setup(options = {}) {
  resetModules();
  // 服务时钟：默认固定 NOW；跨零点用例注入可控时钟，产品与其他用例不受影响。
  const clock = options.now || (() => NOW);
  const db = new MemoryDb();
  // 外部 DB 边界：真实 wx-server-sdk 的 db.command.set 形状，供实际导出入口装配整字段赋值。
  db.command = { set: value => sdkSetField(value) };
  const storage = new MemoryStorage();
  const fileIndex = options.phone?.fileIndex || new Map();
  const captureQueue = [];
  const calls = [];
  const ui = [];
  const modals = [];
  // 传给原生弹窗的非法参数（超长文案）单独留证：只记录，不改变产品调用流程。
  const modalViolations = [];
  const drafts = options.phone?.drafts || new Map();
  const correctionPermits = new Map();
  let refuseCorrection = false, loseCorrectionReceipt = false;
  let counter = 0;
  let openid = 'openid-owner';
  let dropPublish = 0;
  const hold = { action: null, release: null };
  // 本地合成固化配置：明确标注 synthetic，只在本测试进程内注入；真实 siteMedia/config.js
  // 恒为 enabled:false 且平台依据缺证。不写入任何真实环境/主机/凭据。
  const mediaConfig = Object.freeze({
    enabled: true, envId: TARGET_ENV, bucket: SYNTHETIC_BUCKET,
    tempPrefix: 'temp/site-records', finalPrefix: 'final/site-records',
    maxFileBytes: 20 * 1024 * 1024,
    readTotalTimeoutMs: 15000, readIdleTimeoutMs: 5000,
    probeBinarySha256: sha256(PROBE_BINARY),
    probeBinaryExpectedSize: 140345192,
    allowedFormatNames: Object.freeze(['mov,mp4,m4a,3gp,3g2,mj2']),
    videoCodecType: 'video',
    probeArgs: Object.freeze(['-v', 'error', '-of', 'json', '-show_format', '-show_streams', '-i']),
    // 2026-11-11 图片固定参数与本地工程上限（与 siteMedia/config.js 同形，仍为合成值）。
    imageFormatName: 'image2',
    imageCodecName: 'mjpeg',
    imageStreamCodecType: 'video',
    imageContentTypes: Object.freeze(['image/jpeg', 'image/jpg']),
    maxImageDimension: 8192,
    maxImageTotalPixels: 32000000,
    imageProbeArgs: Object.freeze(['-v', 'error', '-of', 'json', '-show_format', '-show_streams',
      '-show_entries', 'stream=codec_type,codec_name,width,height:format=format_name',
      '-protocol_whitelist', 'file', '-format_whitelist', 'image2',
      '-f', 'image2', '-pattern_type', 'none', '-i']),
    tempUrlMaxAgeSeconds: 600,
    platform: Object.freeze({
      rulesVerified: true, tempUrlHostVerified: true, imageParamsVerified: true,
      tempUrlHostAllowlist: Object.freeze(['synthetic-private.local'])
    }),
    syntheticSubstitute: true,
    ...(options.pilotAdmission ? { pilotAdmission: options.pilotAdmission } : {}),
    note: '仅本地合成：不证明存储规则、首次上传归属、HTTPS 主机或图片参数已在平台验证。'
  });
  const MediaAppError = require('../cloudfunctions/memberAccess/service').AppError;
  const mediaCheck = (condition, code, message) => {
    if (!condition) throw new MediaAppError(code, message);
  };
  const boundaries = new MemoryMediaBoundaries(storage, mediaConfig);
  const serviceOptions = {
    now: clock,
    projectArchive: options.projectArchive,
    id: prefix => `${prefix}_${++counter}`,
    bindingNumber: (() => { let n = 1000000000; return () => String(++n); })(),
    inviteCode: (() => { let n = 0; return () => (++n).toString(16).toUpperCase().padStart(18, '0'); })(),
    storage,
    envId: TARGET_ENV,
    siteMediaConfig: mediaConfig,
    siteMediaBoundaries: boundaries,
    postPilotPhoto: async ({ key, bytes }) => {
      const asset = Object.values(db.data.media_assets).find(row => row.cloudPath === key);
      assert.equal(sha256(bytes), asset.photoDigest);
      await storage.upload({ cloudPath: key, openid: asset.ownerOpenid, declared: asset.declared,
        contentByte: bytes[0], filePath: 'synthetic-controlled-receiver' });
      return 204;
    },
    issueCorrectionUpload: async permit => {
      const ticket = 'synthetic-correction-' + (correctionPermits.size + 1);
      correctionPermits.set(ticket, permit);
      return { ticket, url: 'https://synthetic-correction.local/receive' };
    },
    siteMediaSetField: sdkSetField
  };
  const service = createService(db, serviceOptions);
  const { siteRecord: _recordWindow, ...ordinaryPilot } = options.pilotAdmission || {};
  const membershipService = options.pilotAdmission ? createService(db, { ...serviceOptions,
    siteMediaConfig: { ...mediaConfig, pilotAdmission: ordinaryPilot } }) : null;
  // 独立 siteMedia 窄函数：穿过真实导出入口 createMain，只替换外部 SDK/HTTPS/fs/进程/DB 边界。
  // 不再用「整个处理器串行队列」模拟并发；唯一抢占由 media_assets 事务状态 + DB 提交冲突判定。
  const siteMediaEntry = require('../cloudfunctions/siteMedia/index.js');
  const rawSiteMediaHandler = siteMediaEntry.createMain(() => ({
    db, boundaries,
    getWXContext: () => ({ APPID, OPENID: openid, ENV: TARGET_ENV }),
    now: clock, nextId: prefix => `${prefix}_${++counter}`,
    setField: sdkSetField, AppError: MediaAppError, check: mediaCheck
  }), () => mediaConfig);
  const siteMediaHandler = rawSiteMediaHandler;
  const callFunction = async args => {
    calls.push(args);
    let result;
    try {
      if (args.name === 'siteMedia') {
        // 真实窄函数返回 {ok:false,code,message} 或 {ok:true,...}，需还原成员访问入口抛错的形态。
        const out = await siteMediaHandler(args.data);
        if (out && out.ok === false) {
          result = { __rejected: true, error: Object.assign(
            new MediaAppError(out.code, out.message), { facts: out.facts }) };
        } else {
          const { ok, facts, ...rest } = out;
          result = rest;
        }
      } else {
        result = await service.execute(args.data, { APPID, OPENID: openid, ENV: TARGET_ENV });
      }
    } catch (error) { result = { __rejected: true, error }; }
    // 服务端已提交、响应被挂起：用于验证迟到响应不污染失效页面。
    if (hold.action && args.data.action === hold.action) {
      hold.action = null;
      await new Promise(resolve => { hold.release = resolve; });
    }
    if (['publishSiteRecord', 'pilot:publishSiteRecord'].includes(args.data.action) && dropPublish > 0 && !result?.__rejected) {
      dropPublish -= 1; // 服务端已提交，响应丢失
      throw Object.assign(new Error('request timeout'), { code: 'TIMEOUT' });
    }
    if (result && result.__rejected) {
      return { result: { ok: false, code: result.error && result.error.code ? result.error.code : 'SERVER_ERROR',
        message: result.error && result.error.message ? result.error.message : '失败' } };
    }
    return { result: { ok: true, ...result } };
  };
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'develop' } }),
    getStorageSync: key => (drafts.has(key) ? drafts.get(key) : ''),
    setStorageSync: (key, value) => { drafts.set(key, value); },
    removeStorageSync: key => { drafts.delete(key); },
    showToast: args => { ui.push({ type: 'toast', ...args }); },
    showModal: args => {
      const violation = modalTextError(args);
      if (violation) modalViolations.push({ violation, args });
      modals.push(args); ui.push({ type: 'modal', ...args });
    },
    navigateBack: () => { ui.push({ type: 'navigateBack' }); },
    navigateTo: args => { ui.push({ type: 'navigate', ...args }); },
    previewImage: args => { ui.push({ type: 'preview', ...args }); },
    env: { USER_DATA_PATH: 'synthetic-user-data' },
    chooseMedia: async ({ mediaType }) => {
      const type = Array.isArray(mediaType) ? mediaType[0] : mediaType;
      const spec = captureQueue.length ? captureQueue.shift() : {};
      const filePath = spec.path || `wxfile://synthetic-${++counter}-${type}`;
      const declared = {
        mediaType: type,
        contentType: type === 'video' ? 'video/mp4' : 'image/jpeg',
        bytes: spec.bytes === undefined ? 2048 : spec.bytes,
        durationSeconds: type === 'video' ? (spec.durationSeconds === undefined ? 15 : spec.durationSeconds) : 0,
        capturedAt: `${TODAY} 09:30:00`
      };
      fileIndex.set(filePath, { declared, contentByte: spec.contentByte });
      return { tempFiles: [{ tempFilePath: filePath, size: declared.bytes,
        duration: declared.durationSeconds, fileType: type === 'video' ? 'video' : 'image' }] };
    },
    compressImage: async ({ src }) => {
      const target = `${src}.compressed`;
      const entry = fileIndex.get(src) || fileIndex.get(target);
      if (entry) fileIndex.set(target, entry);
      return { tempFilePath: target };
    },
    // R5 原生媒体处理替身：Canvas 2D 烧入导出、官方压缩、时长/大小按输出文件量取。
    // 真机效果仍待验证；这里只证明「上传的是导出文件、事实取自导出文件、错误可阻断」。
    getImageInfo: async ({ src }) => ({ width: 640, height: 480, path: src, type: 'jpeg' }),
    createOffscreenCanvas: ({ width, height }) => {
      const canvas = { width, height, __src: null };
      canvas.getContext = () => ({
        font: '', fillStyle: '',
        drawImage: image => { canvas.__src = image.__src; },
        fillRect: () => {}, fillText: () => {}
      });
      canvas.createImage = () => ({
        __src: null,
        set src(value) { this.__src = value; canvas.__src = value; if (this.onload) setTimeout(() => this.onload(), 0); },
        get src() { return this.__src; }
      });
      return canvas;
    },
    canvasToTempFilePath: async ({ canvas }) => {
      const out = `${canvas.__src}.watermarked.jpg`;
      const entry = fileIndex.get(canvas.__src) || {};
      fileIndex.set(out, { ...entry, declared: { ...(entry.declared || {}),
        bytes: EXPORT_IMAGE_BYTES, contentType: 'image/jpeg', durationSeconds: 0 } });
      return { tempFilePath: out };
    },
    compressVideo: async ({ src }) => {
      const out = `${src}.vcompressed.mp4`;
      const entry = fileIndex.get(src) || {};
      fileIndex.set(out, { ...entry, declared: { ...(entry.declared || {}),
        bytes: EXPORT_VIDEO_BYTES, contentType: 'video/mp4', durationSeconds: 15 } });
      return { tempFilePath: out, size: Math.round(EXPORT_VIDEO_BYTES / 1024) };
    },
    getVideoInfo: async () => ({ duration: 15, width: 640, height: 480 }),
    getFileSystemManager: () => ({
      accessSync: filePath => { if (!fileIndex.has(filePath)) throw missingFileError(); },
      readFileSync: filePath => {
        const file = fileIndex.get(filePath);
        if (!file) throw missingFileError();
        return Uint8Array.from(Buffer.alloc(file.declared.bytes, file.contentByte ?? 0x41)).buffer;
      },
      getFileInfo: ({ filePath, success }) => {
        const entry = fileIndex.get(filePath);
        success({ size: entry ? entry.declared.bytes : 2048 });
      },
      copyFile: ({ srcPath, destPath, success }) => {
        if (fileIndex.has(srcPath)) fileIndex.set(destPath, fileIndex.get(srcPath));
        success?.();
      },
      unlink: ({ filePath, success }) => { fileIndex.delete(filePath); success?.(); }
    }),
    uploadFile: async ({ url, header, filePath, success, fail }) => {
      assert.equal(url, 'https://synthetic-correction.local/receive');
      const permit = correctionPermits.get(header['X-Upload-Ticket']);
      const file = fileIndex.get(filePath);
      const sender = openid;
      if (refuseCorrection) {
        refuseCorrection = false;
        success({ statusCode: 403, data: JSON.stringify({ code: 'CORRECTION_RECEIVE_REJECTED_NO_WRITE', uploadId: permit.uploadId }) });
        return;
      }
      const contentDigest = file && sha256(Buffer.alloc(file.declared.bytes, file.contentByte ?? 0x41));
      const result = await receiveCorrectionUpload(permit, { ownerOpenid: sender, bytes: file?.declared.bytes, contentDigest }, {
        now: clock,
        writeOnce: async () => {
          storage.beforeCorrectionWrite?.();
          const correctionReceipt = warrantyReceiptAtWrite(permit, clock().getTime());
          if (!correctionReceipt) return { expired: true };
          const bytes = Buffer.alloc(file.declared.bytes, file.contentByte ?? 0x41);
          assert.equal(sha256(bytes), permit.contentDigest);
          await storage.upload({ cloudPath: permit.cloudPath, filePath, openid: sender, ...file, correctionReceipt });
          return { accepted: true };
        }
      });
      if (loseCorrectionReceipt && result.statusCode === 204) {
        loseCorrectionReceipt = false;
        fail(new Error('upload timeout'));
      } else success({ ...result, data: JSON.stringify(result.data) });
    },
    cloud: {
      callFunction,
      uploadFile: async args => {
        const entry = fileIndex.get(args.filePath);
        assert.ok(entry, '上传路径必须来自已拍摄的合成影像');
        return storage.upload({ cloudPath: args.cloudPath, filePath: args.filePath,
          openid, declared: entry.declared, contentByte: entry.contentByte });
      }
    }
  };
  const call = (who, action, body = {}) => { openid = who; return service.execute({ action, ...body }, { APPID, OPENID: openid, ENV: TARGET_ENV }); };
  const setOpenid = who => { openid = who; };
  return {
    db, service, membershipService, storage, boundaries, mediaConfig, siteMediaHandler, calls, ui, modals,
    wxContext: () => ({ APPID, OPENID: openid, ENV: TARGET_ENV }),
    modalViolations,
    drafts, fileIndex, captureQueue, call, setOpenid,
    correctionPermits,
    refuseCorrectionOnce: () => { refuseCorrection = true; },
    dropCorrectionReceiptOnce: () => { loseCorrectionReceipt = true; },
    dropPublishOnce: () => { dropPublish = 1; },
    holdAction: action => { hold.action = action; },
    held: () => !!hold.release,
    release: () => { if (hold.release) { const fn = hold.release; hold.release = null; fn(); } },
    queueFile: spec => captureQueue.push(spec)
  };
}

function pageRequire() {
  return name => {
    if (name.endsWith('/project-archive')) return require('../miniprogram/utils/project-archive');
    if (name.endsWith('/primary-owner-home')) return require('../miniprogram/utils/primary-owner-home');
    if (name.endsWith('/pilot-admission')) return require('../miniprogram/utils/pilot-admission');
    if (name.includes('site-media')) return require('../miniprogram/utils/site-media');
    if (name.includes('site-record-client')) return require('../miniprogram/utils/site-record-client');
    if (name.includes('site-record-draft')) return require('../miniprogram/utils/site-record-draft');
    if (name.includes('site-record-correction-cloud')) return require('../miniprogram/utils/site-record-correction-cloud');
    if (name.includes('site-record-correction-local')) return require('../miniprogram/utils/site-record-correction-local');
    if (name.includes('schedule-mvp-check')) return require('../miniprogram/utils/schedule-mvp-check');
    if (name.includes('schedule-mvp-attempt')) return require('../miniprogram/utils/schedule-mvp-attempt');
    if (name.includes('pending-request')) return require('../miniprogram/utils/pending-request');
    if (name.includes('schedule-client')) return require('../miniprogram/utils/schedule-client');
    if (name.includes('schedule-session')) return require('../miniprogram/utils/schedule-session');
    if (name.includes('env-gate')) return require('../miniprogram/utils/env-gate');
    if (name.includes('media')) return require('../miniprogram/utils/media');
    if (name.includes('store')) return require('../miniprogram/utils/store');
    if (name.includes('business')) return require('../miniprogram/utils/business');
    if (name.includes('seed')) return require('../miniprogram/utils/seed');
    if (name.includes('date')) return require('../miniprogram/utils/date');
    if (name.includes('ui')) return { fail: error => { throw error; },
      go: url => { global.wx.navigateTo({ url }); }, context: () => ({}) };
    return {};
  };
}

function loadPage(pageFile, { source, requirePage = pageRequire() } = {}) {
  let definition;
  const ctx = { require: requirePage, Page: value => { definition = value; },
    wx: global.wx, getApp: () => ({ globalData: { cloudReady: true } }),
    getCurrentPages: () => [] };
  vm.runInNewContext(source ?? fs.readFileSync(path.join(__dirname, '../miniprogram/pages', pageFile), 'utf8'), ctx);
  return { ...definition, data: { ...definition.data }, setData(values) { Object.assign(this.data, values); } };
}

const wait = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));

async function seed(env, { projectName = '虚构测试 · 现场记录闭环', trade = '水电', stage = '水电隐蔽工程',
  startDate = TODAY, endDate = '2026-11-06', content = '水电开槽与布管（v1）' } = {}) {
  const owner = await env.call('openid-owner', 'identify');
  await env.db.collection('app_admins').add({ data: { _id: 'primary', userId: owner.userId, status: 'active' } });
  const project = await env.call('openid-owner', 'createProject', { name: projectName });
  // 新模块必须由负责人显式准备 ready/schema；默认缺失一律拒绝。
  await env.call('openid-owner', 'setSiteRecordWriteMode',
    { projectId: project.projectId, mode: 'ready' });
  const managerNumber = (await env.call('openid-manager', 'requestBindingNumber')).bindingNumber;
  await env.call('openid-owner', 'assignManager', { projectId: project.projectId, bindingNumber: managerNumber });
  const invitation = await env.call('openid-manager', 'createInvitation',
    { projectId: project.projectId, role: '师傅', trades: [trade] });
  await env.call('openid-worker', 'applyInvitation', { invitationCode: invitation.invitationCode });
  const worker = await env.call('openid-worker', 'identify');
  const workerNumber = (await env.call('openid-worker', 'requestBindingNumber')).bindingNumber;
  await env.call('openid-manager', 'approveInvitation', { projectId: project.projectId,
    invitationId: invitation.invitationId, applicantNumber: workerNumber });
  const manager = await env.call('openid-manager', 'identify');
  const created = await env.call('openid-manager', 'createSchedule', {
    projectId: project.projectId, requestId: 'req-synthetic-schedule',
    form: { stage, trade, workerUserId: worker.userId,
      startDate, endDate, expectedDate: endDate, restDays: [], content }
  });
  return { projectId: project.projectId, scheduleId: created.scheduleId,
    workerUserId: worker.userId, managerUserId: manager.userId, ownerUserId: owner.userId };
}

async function readyRecordPage(env, ids) {
  installSiteProof([ids.projectId]);
  env.setOpenid('openid-worker');
  const page = loadPage('record/record.js');
  page.onLoad({ projectId: ids.projectId, mode: 'site' });
  await wait();
  assert.equal(page.data.cloudMode, true);
  assert.equal(page.data.project.id, ids.projectId);
  assert.equal(page.data.options.length, 1);
  assert.equal(page.data.siteRecordWritable === undefined, true, '页面数据不得含完整账号编号');
  return page;
}

async function fillAndCapture(page, type, count) {
  page.setData({ location: '厨房、客卫', note: '虚构测试：今日现场进展说明' });
  for (let i = 0; i < count; i++) {
    await page.capture({ currentTarget: { dataset: { type } } });
    await wait(5);
  }
  assert.equal(page.data.media.length, count);
  assert.equal(page.data.submitError, '');
}

// ==================== 源码观察 / 双端规则一致性 ====================

const correctionEvent = dataset => ({ currentTarget: { dataset } });
const correctionAudits = env => Object.values(env.db.data.audit_events || {}).filter(item =>
  ['submitSiteRecordCorrection', 'confirmSiteRecordCorrection'].includes(item.action));

async function correctionFixture(env, type, { inspection = false, dual = false } = {}) {
  const ids = await seed(env);
  const projectId = ids.projectId;
  const grant = await env.call('openid-manager', 'createInvitation', { projectId, role: '主业主' });
  await env.call('openid-owner', 'applyInvitation', { invitationCode: grant.invitationCode });
  const ownerNumber = (await env.call('openid-owner', 'requestBindingNumber')).bindingNumber;
  await env.call('openid-manager', 'approveInvitation', { projectId, invitationId: grant.invitationId,
    applicantNumber: ownerNumber });
  const author = !inspection || dual ? 'openid-worker' : 'openid-manager';
  let publish;
  if (inspection) {
    if (dual) await assignManager(env, ids, author);
    installSiteProof([projectId]);
    env.setOpenid(author);
    const project = loadPage('project/project.js');
    project.onLoad({ id: projectId, mode: 'site' });
    await project.refreshSiteRecords(project.epoch);
    project.publishInspection();
    const route = new URL(env.ui.at(-1).url, 'https://synthetic.invalid');
    assert.equal(route.pathname, '/pages/record/record');
    publish = loadPage('record/record.js');
    publish.onLoad(Object.fromEntries(route.searchParams));
    await wait();
    assert.equal(publish.data.inspectionMode, true);
    publish.setData({ inspectionStage: INSPECTION_STAGE, inspectionTrade: INSPECTION_TRADE });
  } else {
    publish = await readyRecordPage(env, ids);
  }
  const count = type === 'image' ? 3 : 1;
  for (let i = 0; i < count; i++) env.queueFile({ contentByte: 0x41 + i });
  await fillAndCapture(publish, type, count);
  await publish.submit();
  assert.equal(publish.completed, true);
  const original = clone(Object.values(env.db.data.site_records)[0]);
  assert.equal(original.kind, inspection ? 'inspection' : 'worker');
  const recordId = original._id;
  assert.equal(original.mediaVersion, undefined, '原发布为升级前形状');
  const open = async (who, { review = false, id = recordId, loadCorrectionPage = loadPage } = {}) => {
    env.setOpenid(who);
    const project = loadPage('project/project.js');
    project.onLoad({ id: projectId, mode: 'site' });
    await project.refreshSiteRecords(project.epoch);
    if (review || !inspection && who === 'openid-manager' && env.db.data.site_records[recordId].correctionPending) {
      project.toggleSiteCorrectionQueue();
      await wait(10);
      const queued = Array.from(project.data.siteRecords, item => item.id);
      if (inspection) assert.ok(queued.includes(id));
      else assert.deepEqual(queued, [recordId]);
    }
    const row = project.data.siteRecords.find(item => item.id === id);
    assert.ok(row);
    if (review) assert.ok(row.pendingInspectionCorrectionId);
    project.openSiteCorrection(correctionEvent({ record: id, ...(review ? { review: row.pendingInspectionCorrectionId } : {}) }));
    const nav = new URL(env.ui.at(-1).url, 'https://synthetic.invalid');
    assert.equal(nav.pathname, '/pages/record-correction/index');
    const page = loadCorrectionPage('record-correction/index.js');
    page.onLoad(Object.fromEntries(nav.searchParams));
    await page.onShow();
    assert.equal(page.data.error, '');
    return page;
  };
  const select = async (reason, contentByte = 0x52, originalIndex = type === 'image' ? 1 : 0) => {
    const worker = await open(author);
    worker.chooseOriginal(correctionEvent({ id: original.media[originalIndex].id }));
    worker.editReason({ detail: { value: reason } });
    env.queueFile({ contentByte });
    await worker.captureReplacement();
    assert.equal(worker.data.error, '');
    assert.equal(worker.data.replacement.source, 'camera');
    return worker;
  };
  const see = async (page, scope, id, byte) => {
    await page.previewMedia(correctionEvent({ scope, id }));
    assert.equal(page.data.error, '');
    const url = type === 'image' ? env.ui.at(-1).current : page.data.preview.url;
    const obj = env.storage.objects.get(new URL(url).pathname.slice(1));
    assert.equal(obj.finalBytes[0], byte);
    return obj;
  };
  return { ids, projectId, recordId, original, author, open, select, see,
    read: () => env.db.data.site_records[recordId],
    correction: () => Object.values(env.db.data.site_record_corrections)[0] };
}

const correctionState = (env, fx) => ({
  version: fx.read().mediaVersion ?? 0,
  history: (fx.read().correctionHistoryIds || []).length,
  audits: correctionAudits(env).length,
  uploads: env.storage.uploadCalls.length
});
const confirmAudits = env => correctionAudits(env).filter(item => item.action === 'confirmSiteRecordCorrection');

const legacyInspectionSources = new Map();
function loadLegacyInspectionPage() {
  const root = path.resolve(__dirname, '../..');
  // 原客户端三份源码均从审查前提交装入内存，和新版共用同一个本机文件／草稿替身。
  function source(file) {
    if (!legacyInspectionSources.has(file)) {
      legacyInspectionSources.set(file, execFileSync('git', ['show', '04f8865:' + file], { cwd: root, encoding: 'utf8' }));
    }
    return legacyInspectionSources.get(file);
  }
  const common = pageRequire();
  const packages = new Map();
  function requireClient(name) {
    const basename = path.basename(name);
    if (!['site-record-client', 'site-record-correction-cloud'].includes(basename)) return common(name);
    if (!packages.has(basename)) {
      const file = 'miniapp/miniprogram/utils/' + basename + '.js';
      const nativeRequire = createRequire(path.join(root, file));
      const module = { exports: {} };
      vm.runInNewContext(source(file), {
        module, wx: global.wx, Uint8Array,
        require: request => ['./site-record-client', './site-record-correction-cloud'].includes(request)
          ? requireClient(request) : nativeRequire(request)
      }, { filename: '04f8865:' + file });
      packages.set(basename, module.exports);
    }
    return packages.get(basename);
  }
  return loadPage('record-correction/index.js', {
    source: source('miniapp/miniprogram/pages/record-correction/index.js'), requirePage: requireClient
  });
}

for (const trial of [
  { title: '旧版首代明确拒收', allowEnd: true },
  { title: '旧版两次明确拒收', renew: true },
  { title: '旧版先超时再明确拒收', renew: true, unknown: true },
  { title: '新版两次明确拒收', renew: true, current: true, allowEnd: true }
]) {
  for (const reopen of [false, true]) {
    test(`管家巡检影像更正 R2：${trial.title}后${reopen ? '重进' : '同页'}核对`, async t => {
      let clock = NOW;
      const env = setup({ now: () => clock }), fx = await correctionFixture(env, 'video', { inspection: true });
      const reason = '甲的原补拍说明，' + trial.title;
      const oldPage = await fx.open(fx.author, trial.current ? {} : { loadCorrectionPage: loadLegacyInspectionPage });
      oldPage.chooseOriginal(correctionEvent({ id: fx.original.media[0].id }));
      oldPage.editReason({ detail: { value: reason } });
      env.queueFile({ contentByte: 0x52 });
      await oldPage.captureReplacement();
      const firstCalls = env.calls.length;
      const nativeUpload = wx.uploadFile;
      if (trial.unknown) wx.uploadFile = ({ fail }) => fail(new Error('upload timeout'));
      else env.refuseCorrectionOnce();
      await oldPage.submit();
      wx.uploadFile = nativeUpload;
      assert.ok(env.drafts.has(oldPage.key), oldPage.data.error);
      const initial = clone(env.drafts.get(oldPage.key));
      assert.equal(initial.upload.status, trial.unknown ? 'sending' : 'prepared');
      if (trial.renew) {
        clock = new Date(Date.parse(initial.upload.expiresAt) + 1);
        env.refuseCorrectionOnce();
        await oldPage.resume();
      }
      let prior = clone(env.drafts.get(oldPage.key));
      assert.equal(prior.requestId, initial.requestId);
      assert.equal(prior.upload.status, 'prepared');
      assert.equal(prior.uploadWasUncertain, trial.current ? false : undefined);
      assert.equal(env.db.data.media_assets[prior.upload.uploadId].permitGeneration, trial.renew ? 1 : 0);
      assert.equal(env.storage.objects.has(prior.upload.cloudPath), false);
      assert.equal(env.calls.slice(firstCalls).some(item => item.data.action === 'saveSiteRecordCorrection'), false);
      if (trial.unknown && reopen) {
        // 升级后在乙提交前又收到明确拒收，仍无依据补写旧草稿的投递历史。
        env.refuseCorrectionOnce();
        await (await fx.open(fx.author)).resume();
        prior = clone(env.drafts.get(oldPage.key));
      }
      assert.equal(prior.requestId, initial.requestId);
      assert.equal(prior.reason, reason);
      const privateFile = clone(env.fileIndex.get(prior.path));
      assert.ok(privateFile);
      const samePage = !reopen && await fx.open(fx.author);
      env.drafts.delete(oldPage.key);
      await (await fx.select('乙的单独申请。', 0x53)).submit();
      const competing = clone(fx.correction());
      env.drafts.set(oldPage.key, prior);
      const updated = reopen ? await fx.open(fx.author, { review: true }) : samePage;
      if (!reopen) await updated.refresh();
      assert.equal(updated.data.view.pending.id, competing._id);
      const before = { version: 0, history: 0, audits: 1, uploads: 2 };
      assert.deepEqual(correctionState(env, fx), before);
      assert.equal(env.boundaries.writeFinalCalls.length, 2);
      const receipts = clone(env.db.data.site_record_correction_receipts);
      assert.equal(Object.keys(receipts).length, 1);
      const calls = env.calls.length;
      await updated.resume();
      const canEnd = updated.data.canEnd;
      await updated.endRejected(); // 旧版对含糊草稿会在此实际清除。
      assert.deepEqual(correctionState(env, fx), before);
      assert.equal(env.boundaries.writeFinalCalls.length, 2);
      assert.deepEqual(env.db.data.site_record_correction_receipts, receipts);
      assert.deepEqual(fx.correction(), competing);
      assert.equal(env.db.data.media_assets[prior.upload.uploadId].recordId, null);
      assert.equal(env.db.data.media_assets[competing.replacement.id].requestId, competing.requestId);
      assert.ok(env.calls.slice(calls).every(item => ['getSiteRecordCorrections', 'getSiteRecordCorrectionReceipt'].includes(item.data.action)));
      t.diagnostic(JSON.stringify({ record: fx.recordId, oldRequest: prior.requestId, oldPath: prior.path,
        permitGeneration: env.db.data.media_assets[prior.upload.uploadId].permitGeneration,
        kept: env.fileIndex.has(prior.path), competing: competing.requestId, ...before, finalizations: 2, receipts: 1 }));
      if (trial.allowEnd) {
        assert.equal(canEnd, true);
        assert.equal(env.drafts.has(oldPage.key), false);
        assert.equal(env.fileIndex.has(prior.path), false);
      } else {
        assert.equal(updated.data.resume, prior.requestId);
        assert.equal(updated.data.reason, reason);
        assert.deepEqual(env.drafts.get(oldPage.key), prior);
        assert.deepEqual(env.fileIndex.get(prior.path), privateFile);
        assert.equal(canEnd, false);
      }
    });
  }
}

for (const applied of [false, true]) {
  for (const reopen of [false, true]) {
    test(`管家巡检影像更正 R1：另一端${applied ? '已确认' : '待确认'}后${reopen ? '重进' : '同页'}结束未发送申请`, async t => {
      const env = setup(), fx = await correctionFixture(env, 'video', { inspection: true });
      const first = await fx.select('甲的旧补拍。', 0x52);
      env.refuseCorrectionOnce();
      const start = env.calls.length;
      await first.submit();
      const draft = clone(env.drafts.get(first.key));
      assert.equal(draft.upload.status, 'prepared');
      assert.equal(env.calls.slice(start).some(item => item.data.action === 'saveSiteRecordCorrection'), false);
      assert.equal(env.fileIndex.has(draft.path), true);
      env.drafts.delete(first.key); // 切换到同一账号的另一台设备。
      await (await fx.select('乙的有效补拍。', 0x53)).submit();
      const second = fx.correction();
      let page;
      if (applied) {
        await (await fx.open(fx.author, { review: true })).confirm();
        env.drafts.set(first.key, draft);
        page = reopen ? await fx.open(fx.author) : first;
        if (!reopen) await page.refresh();
      } else {
        env.drafts.set(first.key, draft);
        page = await fx.open(fx.author, { review: true });
        if (!reopen) await page.refresh();
      }
      const before = { version: Number(applied), history: Number(applied), audits: applied ? 2 : 1, uploads: 2 };
      assert.deepEqual(correctionState(env, fx), before);
      const receipts = clone(env.db.data.site_record_correction_receipts), finalized = env.boundaries.writeFinalCalls.length;
      const calls = env.calls.length;
      await page.resume();
      assert.equal(page.data.canEnd, true);
      assert.equal(page.data.resume, draft.requestId);
      assert.equal(env.fileIndex.has(draft.path), true);
      if (applied && reopen) {
        const member = Object.values(env.db.data.project_members).find(row => row.userId === fx.ids.managerUserId);
        await env.db.collection('project_members').doc(member._id).update({ data: { roles: ['家庭成员'] } });
        await page.endRejected();
        assert.equal(page.data.resume, draft.requestId);
        assert.equal(env.fileIndex.has(draft.path), true);
        await env.db.collection('project_members').doc(member._id).update({ data: { roles: member.roles } });
        env.boundaries.readTempOverride = { exists: false }; // 缺少原桶原键凭据。
        await page.resume();
        assert.equal(page.data.canEnd, false);
        await page.resume();
        assert.equal(page.data.canEnd, true);
      }
      await page.endRejected();
      assert.equal(page.data.resume, null);
      assert.equal(env.fileIndex.has(draft.path), false);
      assert.ok(env.calls.slice(calls).every(item => ['getSiteRecordCorrections', 'getSiteRecordCorrectionReceipt'].includes(item.data.action)));
      assert.deepEqual(correctionState(env, fx), before);
      assert.equal(env.boundaries.writeFinalCalls.length, finalized);
      assert.deepEqual(env.db.data.site_record_correction_receipts, receipts);
      assert.equal(env.db.data.media_assets[draft.upload.uploadId].recordId, null);
      assert.equal(env.db.data.media_assets[second.replacement.id].requestId, second.requestId);
      if (!applied) {
        assert.equal(page.data.view.pending.id, second._id);
        await fx.see(page, 'pendingOld', undefined, 0x41);
        await fx.see(page, 'pendingNew', undefined, 0x53);
        await page.confirm();
        assert.equal(fx.read().media[0].id, second.replacement.id);
        assert.deepEqual(correctionState(env, fx), { version: 1, history: 1, audits: 2, uploads: 2 });
      } else {
        page.chooseOriginal(correctionEvent({ id: second.replacement.id }));
        page.editReason({ detail: { value: '从新版发起下一笔。' } });
        env.queueFile({ contentByte: 0x54 });
        await page.captureReplacement();
        await page.submit();
        const next = env.db.data.site_record_corrections[fx.read().pendingCorrectionId];
        assert.notEqual(next.requestId, draft.requestId);
        assert.equal(next.previous.id, second.replacement.id);
        await (await fx.open(fx.author, { review: true })).confirm();
        assert.deepEqual(correctionState(env, fx), { version: 2, history: 2, audits: 4, uploads: 3 });
      }
      t.diagnostic(JSON.stringify({ record: fx.recordId, oldRequest: draft.requestId, oldUpload: draft.upload.uploadId,
        second: second.requestId, secondMedia: second.replacement.id, before, final: correctionState(env, fx), checksFinalizations: 0 }));
    });
  }
}

test('管家巡检影像更正 R1：补拍曾送达未知，后续明确拒写也保留原号及文件', async () => {
  let clock = NOW;
  const env = setup({ now: () => clock }), fx = await correctionFixture(env, 'video', { inspection: true });
  const first = await fx.select('甲的旧补拍送达不明。');
  const originalUpload = wx.uploadFile;
  wx.uploadFile = ({ fail }) => fail(new Error('upload timeout'));
  await first.submit();
  wx.uploadFile = originalUpload;
  const requestId = first.data.resume;
  let draft = env.drafts.get(first.key);
  assert.equal(draft.upload.status, 'sending');
  // 等旧许可失效且能确认原键缺失后，续交的第二次上传明确未写。
  clock = new Date(Date.parse(draft.upload.expiresAt) + 1);
  env.refuseCorrectionOnce();
  await first.resume();
  draft = clone(env.drafts.get(first.key));
  assert.equal(draft.upload.status, 'prepared');
  assert.equal(draft.uploadWasUncertain, true);
  env.drafts.delete(first.key);
  await (await fx.select('乙另交。', 0x53)).submit();
  env.drafts.set(first.key, draft);
  const reopened = await fx.open(fx.author, { review: true });
  const before = correctionState(env, fx);
  await reopened.resume();
  assert.equal(reopened.data.resume, requestId);
  assert.equal(reopened.data.canEnd, false);
  await reopened.endRejected();
  await reopened.confirm();
  assert.equal(env.fileIndex.has(draft.path), true);
  assert.deepEqual(correctionState(env, fx), before);
});

test('管家巡检影像更正 R1：已写丢回执从另一笔待确认原号读回', async () => {
  const env = setup(), fx = await correctionFixture(env, 'video', { inspection: true });
  const first = await fx.select('甲已成功但回执丢失。');
  const forward = wx.cloud.callFunction;
  wx.cloud.callFunction = async args => {
    const reply = await forward(args);
    if (args.data.action === 'saveSiteRecordCorrection') throw new Error('request timeout');
    return reply;
  };
  await first.submit();
  wx.cloud.callFunction = forward;
  const draft = env.drafts.get(first.key), applied = fx.correction();
  assert.equal(draft.requestId, applied.requestId);
  assert.equal(env.fileIndex.has(draft.path), true);
  env.drafts.delete(first.key);
  await (await fx.open(fx.author, { review: true })).confirm();
  const other = await fx.open(fx.author);
  other.chooseOriginal(correctionEvent({ id: applied.replacement.id }));
  other.editReason({ detail: { value: '乙在新版申请。' } });
  env.queueFile({ contentByte: 0x53 });
  await other.captureReplacement();
  await other.submit();
  const pendingId = fx.read().pendingCorrectionId;
  env.drafts.set(first.key, draft);
  const review = await fx.open(fx.author, { review: true });
  const before = { version: 1, history: 1, audits: 3, uploads: 3 };
  assert.deepEqual(correctionState(env, fx), before);
  await review.resume();
  assert.equal(review.data.canEnd, false);
  assert.equal(review.data.resume, null);
  assert.equal(env.fileIndex.has(draft.path), false);
  assert.equal(review.data.view.pending.id, pendingId);
  assert.deepEqual(correctionState(env, fx), before);
  assert.equal(correctionAudits(env).filter(row => row.after.requestId === draft.requestId).length, 1);
  await review.confirm();
  assert.deepEqual(correctionState(env, fx), { version: 2, history: 2, audits: 4, uploads: 3 });
});

test('管家巡检影像更正：普通三图同管家两步、历史逐件和跨日工种统计', async t => {
  let clock = NOW;
  const env = setup({ now: () => clock });
  const fx = await correctionFixture(env, 'image', { inspection: true });
  const { projectId, recordId, original, author } = fx;
  const roles = Object.values(env.db.data.project_members).find(row => row.userId === original.authorUserId).roles;
  assert.deepEqual(roles, ['管家']);
  const report = () => env.call(author, 'getTodayTradeReport', { projectId });
  const counts = row => [row.todayReport.dueCount, row.todayReport.doneCount, row.todayReport.pendingCount];
  assert.deepEqual(counts(await report()), [1, 0, 1]);
  const originalReceipt = clone(env.db.data.site_record_receipts);
  const [a, b, c] = original.media.map(item => item.id);
  let owner = await fx.open('openid-owner');
  for (const [id, byte] of [[a, 0x41], [b, 0x42], [c, 0x43]]) await fx.see(owner, 'current', id, byte);
  clock = new Date(NOW.getTime() + 86400000);
  assert.deepEqual(counts(await report()), [1, 0, 1]);
  const manager = await fx.select('补拍原第二张的正确点位。');
  await manager.submit();
  assert.equal(manager.data.error, '');
  const submittedAt = clock.toISOString();
  const pending = fx.correction();
  const before = { version: 0, history: 0, audits: 1, uploads: 4 };
  assert.deepEqual(correctionState(env, fx), before);
  assert.equal(manager.data.view.canConfirm, false, '申请页刷新不提供确认');
  await manager.refresh();
  await manager.confirm();
  assert.deepEqual(correctionState(env, fx), before);
  owner = await fx.open('openid-owner');
  assert.equal(owner.data.view.pending, null);
  assert.deepEqual(Array.from(owner.data.view.record.media, row => row.id), [a, b, c]);
  for (const [id, byte] of [[a, 0x41], [b, 0x42], [c, 0x43]]) await fx.see(owner, 'current', id, byte);
  assert.deepEqual(counts(await report()), [1, 0, 1]);
  const reviewer = await fx.open(author, { review: true });
  assert.equal(reviewer.data.view.pending.reason, '补拍原第二张的正确点位。');
  assert.equal(reviewer.data.view.canConfirm, true);
  await fx.see(reviewer, 'pendingOld', undefined, 0x42);
  await fx.see(reviewer, 'pendingNew', undefined, 0x52);
  assert.deepEqual(correctionState(env, fx), before);
  clock = new Date(clock.getTime() + 120000);
  await reviewer.confirm();
  assert.equal(reviewer.data.error, '');
  assert.deepEqual(correctionState(env, fx), { version: 1, history: 1, audits: 2, uploads: 4 });
  owner = await fx.open('openid-owner');
  assert.deepEqual(Array.from(owner.data.view.record.media, row => row.id), [a, pending.replacement.id, c]);
  for (const [id, byte] of [[a, 0x41], [pending.replacement.id, 0x52], [c, 0x43]]) {
    await fx.see(owner, 'current', id, byte);
    assert.equal(env.db.data.media_assets[id].recordId, recordId);
  }
  await fx.see(owner, 'history', pending._id, 0x42);
  assert.equal(env.db.data.media_assets[b].recordId, recordId);
  assert.match(fs.readFileSync(path.join(__dirname, '../miniprogram/pages/record-correction/index.wxml'), 'utf8'), /已更正/);
  const applied = fx.correction();
  assert.deepEqual([applied.submitted.userId, applied.confirmed.userId], [original.authorUserId, original.authorUserId]);
  assert.deepEqual([applied.submitted.role, applied.confirmed.role], ['管家', '管家']);
  assert.deepEqual([applied.submitted.at, applied.confirmed.at], [submittedAt, clock.toISOString()]);
  const receipts = Object.values(env.db.data.site_record_correction_receipts).map(item => item.result);
  assert.deepEqual(receipts.map(item => item.operation), ['submit', 'confirm']);
  assert.notEqual(applied.requestId, applied.confirmed.requestId);
  assert.deepEqual(receipts.map(item => item.requestId), [applied.requestId, applied.confirmed.requestId]);
  assert.deepEqual(correctionAudits(env).map(row => [row.actorRole, row.actorUserId, row.after.recordKind]),
    [['管家', original.authorUserId, 'inspection'], ['管家', original.authorUserId, 'inspection']]);
  for (const [key, value] of Object.entries(original)) if (key !== 'media') assert.deepEqual(fx.read()[key], value);
  assert.deepEqual(env.db.data.site_record_receipts, originalReceipt);
  assert.deepEqual(counts(await report()), [1, 0, 1]);
  await publishForTrade(env, fx.ids, 'openid-worker', 'synthetic-after-inspection', fx.ids.scheduleId, '水电');
  assert.deepEqual(counts(await report()), [1, 1, 0]);
  clock = NOW;
  assert.deepEqual(counts(await report()), [1, 0, 1]);
  t.diagnostic(JSON.stringify({ projectId, recordId, published: original.requestId, application: applied.requestId,
    confirm: applied.confirmed.requestId, correction: applied._id, media0: [a, b, c], media1: [a, pending.replacement.id, c] }));
});

test('管家巡检影像更正：普通单视频中断续交及两步丢回执，按原号读回', async t => {
  const env = setup();
  const fx = await correctionFixture(env, 'video', { inspection: true });
  const forward = wx.cloud.callFunction, dropped = [];
  wx.cloud.callFunction = async args => {
    const reply = await forward(args);
    if (args.data.action === 'saveSiteRecordCorrection' && reply.result.ok &&
        !dropped.some(item => item.operation === args.data.operation)) {
      dropped.push(args.data);
      throw new Error('request timeout');
    }
    return reply;
  };
  let page = await fx.select('巡检视频选错，现场重录。');
  env.refuseCorrectionOnce();
  await page.submit();
  const originalRequest = page.data.resume;
  const asset = Object.values(env.db.data.media_assets).find(row => row.requestId === originalRequest);
  const file = env.drafts.get(page.key).path;
  assert.equal(asset.recordKind, 'inspection');
  assert.equal(env.fileIndex.has(file), true);
  assert.deepEqual(correctionState(env, fx), { version: 0, history: 0, audits: 0, uploads: 1 });
  env.dropCorrectionReceiptOnce();
  page = await fx.open(fx.author);
  await page.resume();
  assert.equal(page.data.resume, originalRequest);
  assert.equal(env.fileIndex.has(file), true);
  assert.deepEqual(correctionState(env, fx), { version: 0, history: 0, audits: 0, uploads: 2 });
  await page.resume();
  assert.equal(page.data.resume, originalRequest, '申请写后回执丢失');
  assert.deepEqual(correctionState(env, fx), { version: 0, history: 0, audits: 1, uploads: 2 });
  // 同一个账号先核实申请回执，原补拍无重传。
  page = await fx.open(fx.author);
  await page.resume();
  assert.equal(page.data.resume, null);
  assert.equal(env.fileIndex.has(file), false);
  const stillOriginal = await fx.open('openid-owner');
  await fx.see(stillOriginal, 'current', fx.original.media[0].id, 0x41);
  assert.match(stillOriginal.data.preview.label, /录制时间 .*15 秒/);
  const review = await fx.open(fx.author, { review: true });
  await fx.see(review, 'pendingNew', undefined, 0x52);
  await review.confirm();
  const confirmRequest = review.data.resume;
  assert.notEqual(confirmRequest, originalRequest);
  await (await fx.open(fx.author)).resume();
  for (const save of dropped) assert.equal((await env.call(fx.author, save.action, save)).recovered, true);
  assert.deepEqual(correctionState(env, fx), { version: 1, history: 1, audits: 2, uploads: 2 });
  assert.equal(env.boundaries.writeFinalCalls.length, 2);
  const owner = await fx.open('openid-owner');
  await fx.see(owner, 'current', fx.correction().replacement.id, 0x52);
  await fx.see(owner, 'history', fx.correction()._id, 0x41);
  assert.match(owner.data.preview.label, /录制时间 .*15 秒/);
  assert.equal(fx.read().media[0].durationSeconds, 15);
  t.diagnostic(JSON.stringify({ recordId: fx.recordId, original: fx.original.media[0].id, request: originalRequest,
    current: asset._id, confirm: confirmRequest, finalUploads: 2, finalizations: 2, audit: 2 }));
});

test('管家巡检影像更正：兼岗两类申请隔离，原作者资格、错件与只读检查', async () => {
  const env = setup(), fx = await correctionFixture(env, 'image', { inspection: true, dual: true });
  const { projectId, recordId, author, original } = fx;
  const actorId = original.authorUserId;
  const daily = await publishForTrade(env, fx.ids, author, 'synthetic-dual-daily', fx.ids.scheduleId, '水电');
  const authorRow = Object.values(env.db.data.project_members).find(row => row.userId === actorId && row.projectId === projectId);
  assert.ok(authorRow.roles.includes('管家') && authorRow.roles.includes('师傅'));
  const otherManager = Object.values(env.db.data.project_members).find(row =>
    row.userId === fx.ids.managerUserId && row.projectId === projectId);
  assert.ok(otherManager.roles.includes('管家'));
  assert.equal((await fx.open('openid-manager')).data.view.canSubmit, false);
  const prepare = { projectId, correctionRecordId: recordId, recordKind: 'inspection',
    contentDigest: 'a'.repeat(64), replacedMediaId: original.media[1].id, mediaVersion: 0,
    requestId: 'synthetic-preflight', declared: { ...declaredFor('image'), source: 'camera' } };
  await assert.rejects(env.call('openid-manager', 'prepareSiteRecordCorrectionMedia', prepare), { code: 'NO_ACCESS' });
  await env.db.collection('project_members').doc(authorRow._id).update({ data: { roles: ['师傅'] } });
  assert.equal((await fx.open(author)).data.view.canSubmit, false);
  await assert.rejects(env.call(author, 'prepareSiteRecordCorrectionMedia', prepare), { code: 'NO_ACCESS' });
  await env.db.collection('project_members').doc(authorRow._id).update({ data: { roles: authorRow.roles } });
  await assert.rejects(env.call(author, 'prepareSiteRecordCorrectionMedia', { ...prepare, recordKind: 'worker' }), { code: 'NO_ACCESS' });
  await assert.rejects(env.call(author, 'getSiteRecordCorrections', { projectId, recordId: daily.recordId, recordKind: 'inspection' }), { code: 'NO_ACCESS' });
  const other = await env.call('openid-owner', 'createProject', { name: '虚构测试·巡检更正跨项目' });
  await assert.rejects(env.call('openid-owner', 'getSiteRecordCorrections',
    { projectId: other.projectId, recordId, recordKind: 'inspection' }), { code: 'NO_ACCESS' });
  assert.equal(correctionAudits(env).length, 0);
  const inspector = await fx.select('更正巡检影像。', 0x52);
  await inspector.submit();
  const inspectionCorrection = fx.correction();
  const worker = await fx.open(author, { id: daily.recordId });
  const dailyPhoto = worker.data.view.record.media[1].id;
  worker.chooseOriginal(correctionEvent({ id: dailyPhoto }));
  worker.editReason({ detail: { value: '更正日常影像。' } });
  env.queueFile({ contentByte: 0x53 });
  await worker.captureReplacement();
  await worker.submit();
  const dailyRecord = () => env.db.data.site_records[daily.recordId];
  const dailyCorrection = env.db.data.site_record_corrections[dailyRecord().pendingCorrectionId];
  assert.deepEqual([inspectionCorrection.submitted.role, dailyCorrection.submitted.role], ['管家', '师傅']);
  const pendingRequest = { projectId, recordId, recordKind: 'inspection', correctionId: inspectionCorrection._id,
    mediaVersion: 0, mediaId: inspectionCorrection.replacement.id };
  for (const wrong of [{ mediaVersion: 1 }, { recordKind: 'worker' }, { mediaId: dailyCorrection.replacement.id },
    { recordId: daily.recordId }, { projectId: other.projectId }]) {
    await assert.rejects(env.call(author, 'getSiteRecordMediaAccess', { ...pendingRequest, ...wrong }), { code: 'NO_ACCESS' });
  }
  await assert.rejects(env.call('openid-owner', 'getSiteRecordMediaAccess', pendingRequest), { code: 'NO_ACCESS' });
  const decision = { projectId, recordId, recordKind: 'inspection', requestId: 'synthetic-direct-review',
    mediaVersion: 0, operation: 'confirm', correctionId: inspectionCorrection._id };
  await assert.rejects(env.call(author, 'saveSiteRecordCorrection', decision), { code: 'BAD_INPUT' });
  await env.call('openid-owner', 'setSiteRecordWriteMode', { projectId, mode: 'maintenance' });
  const readOnly = await fx.open(author, { review: true });
  assert.equal(readOnly.data.view.canConfirm, false);
  await fx.see(readOnly, 'pendingOld', undefined, 0x42);
  await assert.rejects(env.call(author, 'saveSiteRecordCorrection',
    { ...decision, reviewCorrectionId: inspectionCorrection._id }), { code: 'SITE_RECORD_NOT_WRITABLE' });
  assert.deepEqual(correctionState(env, fx), { version: 0, history: 0, audits: 2, uploads: 8 });
  await env.call('openid-owner', 'setSiteRecordWriteMode', { projectId, mode: 'ready' });
  await (await fx.open(author, { review: true })).confirm();
  await assert.rejects(env.call(author, 'saveSiteRecordCorrection',
    { ...decision, reviewCorrectionId: dailyCorrection._id, correctionId: dailyCorrection._id }), { code: 'SITE_CORRECTION_CONFLICT' });
  await assert.rejects(env.call(author, 'saveSiteRecordCorrection',
    { ...decision, requestId: 'synthetic-stale-inspection-confirm', reviewCorrectionId: inspectionCorrection._id }),
    { code: 'SITE_CORRECTION_CONFLICT' });
  assert.equal(dailyRecord().pendingCorrectionId, dailyCorrection._id);
  assert.equal(dailyRecord().media[1].id, dailyPhoto);
  assert.equal(fx.correction().confirmed.role, '管家');
  assert.equal(fx.correction().confirmed.userId, actorId);
  const archivalState = { version: 1, history: 1, audits: 3, uploads: 8 };
  assert.deepEqual(correctionState(env, fx), archivalState);
  await env.db.collection('projects').doc(projectId).update({ data: { status: 'completed' } });
  const archive = await fx.open(author);
  assert.equal(archive.data.view.writable.allowed, false);
  assert.equal(archive.data.view.canSubmit, false);
  await fx.see(archive, 'history', inspectionCorrection._id, 0x42);
  await assert.rejects(env.call(author, 'prepareSiteRecordCorrectionMedia', { ...prepare, mediaVersion: 1 }), { code: 'NO_ACCESS' });
  assert.deepEqual(correctionState(env, fx), archivalState);
});

for (const reenter of [false, true]) {
  const entry = reenter ? '重进' : '同页';
  test(`现场记录影像更正 R2：师傅从${entry}结束已拒写的旧申请再提交`, async t => {
    const env = setup(), fx = await correctionFixture(env, 'image');
    let worker = await fx.select('重复原图的旧申请。', 0x42);
    await worker.submit();
    assert.equal(worker.data.canRetake, true);
    const draft = env.drafts.get(worker.key), old = draft.requestId;
    assert.equal(env.fileIndex.has(draft.path), true);
    env.drafts.delete(worker.key); // 另一端使用独立本机草稿。
    await (await fx.select('另一端有效的第 1 版。')).submit();
    const first = fx.correction();
    await (await fx.open('openid-manager')).confirm();
    env.drafts.set(worker.key, draft);
    const before = { version: 1, history: 1, audits: 2, uploads: 5 };
    assert.deepEqual(correctionState(env, fx), before);
    if (reenter) {
      worker = await fx.open('openid-worker');
      await worker.resume();
    } else {
      env.setOpenid('openid-worker');
      await worker.retake();
    }
    assert.equal(worker.data.resume, old);
    assert.equal(worker.data.canEnd, true);
    assert.equal(env.fileIndex.has(draft.path), true);
    const receipts = clone(env.db.data.site_record_correction_receipts);
    await worker.endRejected();
    assert.equal(worker.data.resume, null);
    assert.equal(env.fileIndex.has(draft.path), false);
    assert.deepEqual(correctionState(env, fx), before);
    assert.deepEqual(env.db.data.site_record_correction_receipts, receipts);
    const target = worker.data.view.record.media[1].id;
    assert.equal(target, first.replacement.id);
    worker.chooseOriginal(correctionEvent({ id: target }));
    worker.editReason({ detail: { value: '从最新版选择并再次更正。' } });
    env.queueFile({ contentByte: 0x53 });
    await worker.captureReplacement();
    await worker.submit();
    const second = env.db.data.site_record_corrections[fx.read().pendingCorrectionId];
    assert.notEqual(second.requestId, old);
    assert.equal(second.previous.id, target);
    await (await fx.open('openid-manager')).confirm();
    assert.deepEqual(correctionState(env, fx), { version: 2, history: 2, audits: 4, uploads: 6 });
    assert.equal(env.db.data.media_assets[draft.upload.uploadId].recordId, null);
    t.diagnostic(JSON.stringify({ record: fx.recordId, ended: old, before, first: first.requestId,
      second: second.requestId, secondMedia: second.replacement.id }));
  });

  test(`现场记录影像更正 R2：管家从${entry}结束已拒写旧确认再办理新申请`, async t => {
    const env = setup(), fx = await correctionFixture(env, 'image');
    await (await fx.select('第一笔有效申请。')).submit();
    const first = fx.correction();
    let stale = await fx.open('openid-manager');
    await (await fx.open('openid-manager')).confirm();
    await stale.confirm();
    const old = stale.data.resume;
    assert.ok(old);
    await (await fx.select('第二笔有效申请。', 0x53, 2)).submit();
    const second = env.db.data.site_record_corrections[fx.read().pendingCorrectionId];
    const before = { version: 1, history: 1, audits: 3, uploads: 5 };
    assert.deepEqual(correctionState(env, fx), before);
    if (reenter) {
      stale = await fx.open('openid-manager');
      await stale.resume();
    } else env.setOpenid('openid-manager');
    assert.equal(stale.data.resume, old);
    assert.equal(stale.data.canEnd, true);
    if (reenter) {
      const member = Object.values(env.db.data.project_members).find(row =>
        row.projectId === fx.projectId && row.userId === fx.ids.managerUserId);
      await env.db.collection('project_members').doc(member._id).update({ data: { roles: ['家庭成员'] } });
      await stale.endRejected();
      assert.equal(stale.data.resume, old);
      assert.equal(stale.data.canEnd, false);
      assert.deepEqual(correctionState(env, fx), before);
      await env.db.collection('project_members').doc(member._id).update({ data: { roles: member.roles } });
      await stale.resume();
      assert.equal(stale.data.canEnd, true);
    }
    const receipts = clone(env.db.data.site_record_correction_receipts);
    await stale.endRejected();
    assert.equal(stale.data.resume, null);
    assert.equal(stale.data.view.pending.id, second._id);
    assert.deepEqual(correctionState(env, fx), before);
    assert.deepEqual(env.db.data.site_record_correction_receipts, receipts);
    await stale.confirm();
    assert.deepEqual(correctionState(env, fx), { version: 2, history: 2, audits: 4, uploads: 5 });
    const confirms = confirmAudits(env);
    assert.deepEqual(confirms.map(item => item.after.correctionId), [first._id, second._id]);
    assert.ok(confirms.every(item => item.after.requestId !== old));
    assert.notEqual(confirms[0].after.requestId, confirms[1].after.requestId);
    for (const row of [first, second]) {
      const media = env.db.data.media_assets[row.replacement.id];
      assert.equal(media.requestId, row.requestId);
      assert.equal(media.recordId, fx.recordId);
      assert.equal(media.correctionId, row._id);
    }
    t.diagnostic(JSON.stringify({ record: fx.recordId, ended: old, before,
      applications: [first.requestId, second.requestId], confirmations: confirms.map(item => item.after.requestId),
      media: [first.replacement.id, second.replacement.id] }));
  });
}

test('现场记录影像更正 R2：师傅送达未知及单次查无回执保留原文件', async () => {
  const env = setup(), fx = await correctionFixture(env, 'image');
  const page = await fx.select('这笔提交等待核实。');
  const forward = wx.cloud.callFunction;
  wx.cloud.callFunction = args => {
    if (args.data.action === 'saveSiteRecordCorrection') throw new Error('request timeout');
    return forward(args);
  };
  await page.submit();
  const draft = env.drafts.get(page.key);
  wx.cloud.callFunction = forward;
  env.drafts.delete(page.key);
  await (await fx.select('另一端在等待期间推进。', 0x53)).submit();
  await (await fx.open('openid-manager')).confirm();
  env.drafts.set(page.key, draft);
  const worker = await fx.open('openid-worker');
  const before = correctionState(env, fx), calls = env.calls.length;
  await worker.resume();
  await worker.endRejected();
  assert.equal(worker.data.canEnd, false);
  assert.equal(worker.data.resume, draft.requestId);
  assert.equal(env.fileIndex.has(draft.path), true);
  assert.deepEqual(env.calls.slice(calls).map(item => item.data.action), ['getSiteRecordCorrectionReceipt']);
  assert.deepEqual(correctionState(env, fx), before);
});

test('现场记录影像更正 R2：管家旧确认无回执且送达未知，原号复核后才可结束', async () => {
  const env = setup(), fx = await correctionFixture(env, 'image');
  await (await fx.select('初次更正。')).submit();
  const first = fx.correction();
  const oldPage = await fx.open('openid-manager');
  await (await fx.open('openid-manager')).confirm();
  const forward = wx.cloud.callFunction;
  const attempted = [];
  // 用旧客户端草稿形状。升级前的冲突未落拒写凭据，或原尝试仍等待送达。
  wx.cloud.callFunction = args => {
    if (args.data.action === 'saveSiteRecordCorrection') {
      attempted.push(args.data);
      throw new Error('request timeout');
    }
    return forward(args);
  };
  await oldPage.confirm();
  const draft = env.drafts.get(oldPage.key);
  const manager = await fx.open('openid-manager');
  const before = correctionState(env, fx);
  await manager.resume();
  await manager.endRejected();
  assert.equal(manager.data.resume, draft.requestId);
  assert.equal(manager.data.canEnd, false);
  assert.equal(attempted.length, 2);
  assert.deepEqual(attempted[0], attempted[1]);
  assert.equal(attempted[0].correctionId, first._id);
  assert.deepEqual(correctionState(env, fx), before);
  wx.cloud.callFunction = forward;
  await manager.resume();
  assert.equal(manager.data.resume, draft.requestId);
  assert.equal(manager.data.canEnd, true);
  await manager.endRejected();
  assert.equal(manager.data.resume, null);
  assert.deepEqual(correctionState(env, fx), before);
});

test('现场记录影像更正 R2：已保存丢回执升版后按原号读回两笔成功', async () => {
  const env = setup(), fx = await correctionFixture(env, 'image');
  const forward = wx.cloud.callFunction;
  wx.cloud.callFunction = async args => {
    const reply = await forward(args);
    if (args.data.action === 'saveSiteRecordCorrection' && reply.result.ok) throw new Error('request timeout');
    return reply;
  };
  const oldWorker = await fx.select('提交已成功，回执丢失。');
  await oldWorker.submit();
  const applicantDraft = env.drafts.get(oldWorker.key);
  const oldManager = await fx.open('openid-manager');
  await oldManager.confirm();
  const managerDraft = env.drafts.get(oldManager.key);
  assert.deepEqual(correctionState(env, fx), { version: 1, history: 1, audits: 2, uploads: 4 });
  wx.cloud.callFunction = forward;
  for (const [who, draft] of [['openid-worker', applicantDraft], ['openid-manager', managerDraft]]) {
    const page = await fx.open(who);
    assert.equal(page.data.resume, draft.requestId);
    await page.resume();
    assert.equal(page.data.canEnd, false);
    assert.equal(page.data.resume, null);
    assert.match(page.data.notice, /已提交更正|已确认更正/);
    assert.equal(env.drafts.has(page.key), false);
  }
  const requests = correctionAudits(env).map(row => row.after.requestId);
  assert.deepEqual(requests, [applicantDraft.requestId, managerDraft.requestId]);
  assert.equal(env.fileIndex.has(applicantDraft.path), false);
  assert.deepEqual(correctionState(env, fx), { version: 1, history: 1, audits: 2, uploads: 4 });
});

test('现场记录影像更正 R2：错误申请的版本冲突不能冒用旧确认凭据', async () => {
  const env = setup(), fx = await correctionFixture(env, 'image');
  await (await fx.select('原合法更正。')).submit();
  await (await fx.open('openid-manager')).confirm();
  const body = { projectId: fx.projectId, recordId: fx.recordId, requestId: 'synthetic-wrong-correction-r2',
    correctionId: 'synthetic-unrelated-correction', mediaVersion: 0, operation: 'confirm' };
  await assert.rejects(env.call('openid-manager', 'saveSiteRecordCorrection', body), { code: 'SITE_CORRECTION_CONFLICT' });
  const receipt = await env.call('openid-manager', 'getSiteRecordCorrectionReceipt', body);
  assert.equal(receipt.found, false);
  assert.equal(receipt.rejection, undefined);
  assert.equal(receipt.endAllowed, undefined);
  assert.deepEqual(correctionState(env, fx), { version: 1, history: 1, audits: 2, uploads: 4 });
});

for (const reenter of [false, true]) {
  const entry = reenter ? '重进' : '同页';
  test(`现场记录影像更正 R1：过期明确未写从${entry}续交`, async t => {
    let clock = NOW;
    const env = setup({ now: () => clock });
    const fx = await correctionFixture(env, 'video');
    let worker = await fx.select('保留原编号和原视频。');
    env.refuseCorrectionOnce();
    await worker.submit();
    const requestId = worker.data.resume;
    const old = clone(Object.values(env.db.data.media_assets).find(item => item.requestId === requestId));
    const copy = [...env.fileIndex.keys()].find(path => path.includes(requestId));
    assert.ok(copy);
    assert.equal(env.storage.objects.has(old.cloudPath), false);
    clock = new Date(Date.parse(old.expiresAt) + 1);
    if (reenter) worker = await fx.open('openid-worker');
    await worker.resume();
    assert.equal(env.storage.objects.has(old.cloudPath), false, '过期旧路径新增对象数应为 0');
    assert.equal(worker.data.error, '');
    const asset = env.db.data.media_assets[old._id];
    assert.notEqual(asset.cloudPath, old.cloudPath);
    assert.equal(asset.fileID.endsWith(asset.cloudPath), true);
    const accepted = env.storage.objects.get(asset.cloudPath);
    assert.equal(accepted.filePath, copy);
    await (await fx.open('openid-manager')).confirm();
    assert.equal(fx.read().mediaVersion, 1);
    assert.equal(Object.keys(env.db.data.site_record_corrections).length, 1);
    assert.deepEqual(correctionAudits(env).map(row => row.action), ['submitSiteRecordCorrection', 'confirmSiteRecordCorrection']);
    assert.equal(env.boundaries.writeFinalCalls.length, 2);
    assert.equal(env.storage.uploadCalls.filter(row => row.cloudPath === asset.cloudPath).length, 1);
    t.diagnostic(JSON.stringify({ record: fx.recordId, requestId, upload: old._id,
      oldWrites: 0, validUploads: 1, newFinalizations: 1, applications: 1, confirmations: 1, audit: 2 }));
  });

  test(`现场记录影像更正 R1：重复影像拒写后从${entry}核对并重拍`, async t => {
    const env = setup();
    const fx = await correctionFixture(env, 'image');
    let worker = await fx.select('更新现场角度。', 0x42);
    const originalCall = wx.cloud.callFunction;
    if (reenter) wx.cloud.callFunction = async args => {
      const result = await originalCall(args);
      if (args.data.action === 'saveSiteRecordCorrection' && result.result.code === 'MEDIA_DUPLICATE') {
        wx.cloud.callFunction = originalCall;
        throw new Error('request timeout');
      }
      return result;
    };
    await worker.submit();
    assert.ok(worker.data.resume);
    assert.equal(worker.data.canRetake, !reenter, '丢失拒写回执时不能先行放开旧草稿');
    const rejectedId = worker.data.resume;
    assert.equal(correctionAudits(env).length, 0);
    assert.equal(fx.read().mediaVersion ?? 0, 0);
    const rejectedAsset = Object.values(env.db.data.media_assets).find(item => item.requestId === rejectedId);
    if (reenter) worker = await fx.open('openid-worker');
    await worker.resume();
    assert.equal(worker.data.canRetake, true);
    assert.match(worker.data.error, /不能复用当前影像/);
    await worker.retake();
    assert.equal(worker.data.resume, null);
    assert.equal(worker.data.reason, '更新现场角度。');
    assert.equal(worker.data.selected.id, fx.original.media[1].id);
    assert.equal(worker.data.replacement, null);
    assert.equal(correctionAudits(env).length, 0);
    env.queueFile({ contentByte: 0x52 });
    await worker.captureReplacement();
    await worker.submit();
    const applied = fx.correction();
    assert.notEqual(applied.requestId, rejectedId);
    await (await fx.open('openid-manager')).confirm();
    const owner = await fx.open('openid-owner');
    await fx.see(owner, 'current', applied.replacement.id, 0x52);
    await fx.see(owner, 'history', applied._id, 0x42);
    assert.equal(owner.data.view.mediaVersion, 1);
    assert.equal(correctionAudits(env).length, 2);
    assert.equal(env.db.data.media_assets[rejectedAsset._id].recordId, null);
    t.diagnostic(JSON.stringify({ record: fx.recordId, rejectedId, rejectedUpload: rejectedAsset._id,
      applied: applied._id, previous: applied.previous.id, replacement: applied.replacement.id, audits: 2 }));
  });

  test(`现场记录影像更正 R1：未提交表单${reenter ? '隐藏后返回' : '重新读取'}`, async () => {
    const env = setup();
    const fx = await correctionFixture(env, 'image');
    const worker = await fx.select('同一文件和说明。');
    const before = { id: worker.data.selected.id, path: worker.data.replacement.path, reason: worker.data.reason };
    const callsAt = env.calls.length, uploads = env.storage.uploadCalls.length;
    env.holdAction('getSiteRecordCorrections');
    if (reenter) worker.onHide();
    const reading = reenter ? worker.onShow() : worker.refresh();
    await wait(5);
    assert.equal(worker.data.selected, null);
    assert.equal(worker.data.replacement, null);
    assert.equal(env.held(), true);
    env.release();
    await reading;
    assert.equal(worker.data.selected?.id, before.id);
    assert.equal(worker.data.replacement?.path, before.path);
    assert.equal(worker.data.reason, before.reason);
    assert.equal(correctionAudits(env).length, 0);
    assert.equal(env.storage.uploadCalls.length, uploads);
    assert.deepEqual(env.calls.slice(callsAt).map(entry => entry.data.action), ['getSiteRecordCorrections']);
    await worker.submit();
    assert.equal(worker.data.error, '');
    assert.equal(correctionAudits(env).length, 1);
  });
}

test('现场记录影像更正 R1：收件在截止前、确认在截止后且上传回执丢失', async () => {
  let clock = NOW;
  const env = setup({ now: () => clock });
  const fx = await correctionFixture(env, 'video');
  const worker = await fx.select('找回截止前入库的视频。');
  env.dropCorrectionReceiptOnce();
  await worker.submit();
  const requestId = worker.data.resume;
  const asset = Object.values(env.db.data.media_assets).find(item => item.requestId === requestId);
  const received = env.storage.objects.get(asset.cloudPath);
  assert.ok(received.correctionReceipt.receivedAtMs < Date.parse(asset.expiresAt));
  clock = new Date(Date.parse(asset.expiresAt) + 1);
  await (await fx.open('openid-worker')).resume();
  assert.equal(env.storage.objects.get(asset.cloudPath), received);
  assert.equal(env.correctionPermits.size, 1);
  assert.equal(env.storage.uploadCalls.filter(item => item.cloudPath === asset.cloudPath).length, 1);
  assert.equal(fx.correction().requestId, requestId);
  await (await fx.open('openid-manager')).confirm();
  assert.equal(env.boundaries.writeFinalCalls.length, 2);
  assert.equal(correctionAudits(env).length, 2);
});

test('现场记录影像更正 R1：实际收件跨截止、未知或错误的缺失证据保持原笔', async () => {
  let clock = NOW;
  const env = setup({ now: () => clock });
  const fx = await correctionFixture(env, 'video');
  const worker = await fx.select('收件前后核对原对象。');
  env.storage.beforeCorrectionWrite = () => {
    const active = [...env.correctionPermits.values()].at(-1);
    clock = new Date(active.expiresAtMs);
    env.storage.beforeCorrectionWrite = null;
  };
  await worker.submit();
  const requestId = worker.data.resume;
  const asset = Object.values(env.db.data.media_assets).find(item => item.requestId === requestId);
  const previousPath = asset.cloudPath;
  const copy = [...env.fileIndex.keys()].find(path => path.includes(requestId));
  assert.equal(env.storage.objects.has(previousPath), false);
  assert.equal(env.boundaries.writeFinalCalls.length, 1);
  assert.equal(correctionAudits(env).length, 0);
  for (const evidence of [{ exists: false }, { exists: false,
    missingObject: { env: TARGET_ENV, bucket: 'synthetic-other-bucket', cloudPath: previousPath } }]) {
    env.boundaries.readTempOverride = evidence;
    await worker.resume();
    assert.match(worker.data.error, /状态待核实/);
    assert.equal(worker.data.resume, requestId);
    assert.equal(env.fileIndex.has(copy), true);
    assert.equal(env.correctionPermits.size, 1);
    assert.equal(env.db.data.media_assets[asset._id].cloudPath, previousPath);
    assert.equal(env.storage.uploadCalls.length, 1);
    assert.equal(env.boundaries.writeFinalCalls.length, 1);
    assert.equal(correctionAudits(env).length, 0);
  }
  await worker.resume();
  assert.equal(worker.data.error, '');
  assert.equal(env.storage.objects.has(previousPath), false);
  assert.equal(env.storage.uploadCalls.length, 2);
  await (await fx.open('openid-manager')).confirm();
  assert.equal(correctionAudits(env).length, 2);
});

test('现场记录影像更正 R1：送达未知有效期内保留原笔，截止后先核实文件', async () => {
  let clock = NOW;
  const env = setup({ now: () => clock });
  const fx = await correctionFixture(env, 'video');
  const worker = await fx.select('上传断线保留补拍。');
  const send = wx.uploadFile;
  wx.uploadFile = ({ fail }) => fail(new Error('upload timeout'));
  await worker.submit();
  wx.uploadFile = send;
  const requestId = worker.data.resume;
  const asset = Object.values(env.db.data.media_assets).find(item => item.requestId === requestId);
  const copy = [...env.fileIndex.keys()].find(path => path.includes(requestId));
  await worker.resume();
  assert.match(worker.data.error, /送达结果待核实/);
  assert.equal(env.correctionPermits.size, 1);
  assert.equal(env.storage.uploadCalls.length, 1);
  clock = new Date(Date.parse(asset.expiresAt) + 1);
  env.fileIndex.get(copy).contentByte = 0x43;
  await worker.resume();
  assert.match(worker.data.error, /文件内容已变化/);
  assert.equal(env.storage.uploadCalls.length, 1);
  assert.equal(correctionAudits(env).length, 0);
  assert.equal(worker.data.resume, requestId);
  env.fileIndex.get(copy).contentByte = 0x52;
  await worker.resume();
  assert.equal(worker.data.error, '');
  assert.equal(env.storage.objects.has(asset.cloudPath), false);
  assert.equal(correctionAudits(env).length, 1);
});

test('现场记录影像更正 R1：未提交表单换账号或已变版时收起', async () => {
  const env = setup();
  const fx = await correctionFixture(env, 'image');
  const original = await fx.select('这份说明归原师傅。');
  original.onHide();
  env.setOpenid('openid-manager');
  await original.onShow();
  assert.equal(original.data.reason, '');
  assert.equal(original.data.selected, null);
  assert.equal(original.data.replacement, null);
  assert.equal(correctionAudits(env).length, 0);
  const outdated = await fx.select('这份更正属于旧版本。');
  outdated.onHide();
  const alternate = await fx.select('另一端已经补拍和提交。', 0x53);
  await alternate.submit();
  await (await fx.open('openid-manager')).confirm();
  env.setOpenid('openid-worker');
  const uploads = env.storage.uploadCalls.length;
  await outdated.onShow();
  assert.equal(outdated.data.view.mediaVersion, 1);
  assert.equal(outdated.data.reason, '');
  assert.equal(outdated.data.selected, null);
  assert.equal(outdated.data.replacement, null);
  assert.equal(env.storage.uploadCalls.length, uploads);
  assert.equal(correctionAudits(env).length, 2);
});

test('现场记录影像更正：普通三身份逐张核对照片、旧记录与两日统计', async t => {
  let instant = NOW;
  const env = setup({ now: () => instant });
  const fx = await correctionFixture(env, 'image');
  const report = () => env.call('openid-manager', 'getTodayTradeReport', { projectId: fx.projectId });
  const before = await report();
  const early = await fx.open('openid-owner');
  const [a, b, c] = fx.original.media.map(item => item.id);
  for (const [id, byte] of [[a, 0x41], [b, 0x42], [c, 0x43]]) await fx.see(early, 'current', id, byte);
  instant = new Date(NOW.getTime() + 86400000);
  const next = await report();
  assert.deepEqual([before.todayReport.doneCount, before.todayReport.pendingCount,
    next.todayReport.doneCount, next.todayReport.pendingCount], [1, 0, 0, 1]);
  const originalReceipt = JSON.stringify(env.db.data.site_record_receipts);
  const worker = await fx.select('原第二张角度传错，已补拍对应点位。');
  assert.match(worker.data.replacement.path, /watermarked\.jpg$/);
  await worker.submit();
  assert.equal(worker.data.error, '');
  const pending = fx.correction(), replacement = pending.replacement.id;
  assert.equal(fx.read().mediaVersion, undefined);
  assert.deepEqual(fx.read().media.map(item => item.id), [a, b, c]);
  assert.equal(correctionAudits(env).length, 1);
  const ownerWaiting = await fx.open('openid-owner');
  assert.equal(ownerWaiting.data.view.pending, null);
  assert.deepEqual(Array.from(ownerWaiting.data.view.record.media, item => item.id), [a, b, c]);
  await assert.rejects(env.call('openid-owner', 'getSiteRecordMediaAccess', { projectId: fx.projectId,
    recordId: fx.recordId, correctionId: pending._id, mediaId: replacement, mediaVersion: 0 }), { code: 'NO_ACCESS' });
  const manager = await fx.open('openid-manager');
  assert.equal(manager.data.view.pending.reason, pending.reason);
  await fx.see(manager, 'pendingOld', undefined, 0x42);
  await fx.see(manager, 'pendingNew', undefined, 0x52);
  await manager.confirm();
  assert.equal(manager.data.error, '');
  const done = await fx.open('openid-owner');
  assert.equal(done.data.view.mediaVersion, 1);
  assert.deepEqual(Array.from(done.data.view.record.media, item => item.id), [a, replacement, c]);
  for (const [id, byte] of [[a, 0x41], [replacement, 0x52], [c, 0x43]]) await fx.see(done, 'current', id, byte);
  await fx.see(done, 'history', pending._id, 0x42);
  const row = fx.correction();
  assert.deepEqual([row.submitted.userId, row.confirmed.userId, row.submitted.role, row.confirmed.role,
    row.submitted.at, row.confirmed.at], [fx.ids.workerUserId, fx.ids.managerUserId, '师傅', '管家',
    instant.toISOString(), instant.toISOString()]);
  assert.equal(row.previous.id, b);
  assert.equal(row.replacement.source, 'camera');
  assert.equal(row.replacement.watermarkText, '拍摄时间 ' + row.replacement.capturedAt);
  for (const id of [a, b, c, replacement]) {
    const asset = env.db.data.media_assets[id];
    assert.equal(asset.recordId, fx.recordId);
    assert.equal(sha256(env.storage.objects.get(cloudPathFrom(asset.finalFileID)).finalBytes), asset.frozen.sha256);
  }
  assert.equal(correctionAudits(env).length, 2);
  assert.equal(Object.values(env.db.data.site_record_correction_receipts).length, 2);
  assert.equal(JSON.stringify(env.db.data.site_record_receipts), originalReceipt);
  assert.equal(Object.keys(env.db.data.site_records).length, 1);
  for (const [key, value] of Object.entries(fx.original)) {
    if (key !== 'media') assert.deepEqual(fx.read()[key], value, '保留原记录字段 ' + key);
  }
  assert.deepEqual(await report(), next);
  instant = NOW;
  assert.deepEqual(await report(), before);
  t.diagnostic(JSON.stringify({ project: fx.projectId, record: fx.recordId, correction: row._id,
    before: [a, b, c], current: [a, replacement, c], historical: b, version: 1, history: 1, audits: 2 }));
});

test('现场记录影像更正：视频上传中断、两次业务回执丢失、按原号和历史恢复', async t => {
  const env = setup();
  const fx = await correctionFixture(env, 'video');
  let worker = await fx.select('重录以补齐原现场画面。');
  const baseCall = wx.cloud.callFunction;
  const saves = [];
  wx.cloud.callFunction = async args => {
    const response = await baseCall(args);
    if (args.data.action === 'saveSiteRecordCorrection' && !saves.some(item => item.operation === args.data.operation)) {
      saves.push(args.data);
      throw new Error('request timeout');
    }
    return response;
  };
  env.refuseCorrectionOnce();
  await worker.submit();
  const requestId = worker.data.resume;
  const asset = Object.values(env.db.data.media_assets).find(item => item.requestId === requestId);
  assert.equal(env.storage.objects.has(asset.cloudPath), false);
  assert.equal(correctionAudits(env).length, 0);
  env.dropCorrectionReceiptOnce();
  worker = await fx.open('openid-worker');
  assert.equal(worker.data.resume, requestId);
  assert.equal(worker.data.reason, '重录以补齐原现场画面。');
  await worker.resume();
  assert.equal(env.storage.objects.has(asset.cloudPath), true);
  assert.equal(correctionAudits(env).length, 0);
  worker = await fx.open('openid-worker');
  await worker.resume();
  assert.equal(correctionAudits(env).length, 1);
  assert.equal(worker.data.resume, requestId);
  await worker.resume();
  assert.equal(worker.data.resume, null);
  assert.equal(env.storage.uploadCalls.filter(item => item.cloudPath === asset.cloudPath).length, 1);
  const manager = await fx.open('openid-manager');
  await manager.confirm();
  assert.ok(manager.data.resume);
  const reopened = await fx.open('openid-manager');
  await reopened.resume();
  assert.equal(reopened.data.resume, null);
  assert.equal(fx.read().mediaVersion, 1);
  assert.equal(correctionAudits(env).length, 2);
  assert.equal(Object.keys(env.db.data.site_record_corrections).length, 1);
  assert.equal(Object.keys(env.db.data.site_record_correction_receipts).length, 2);
  assert.equal(env.boundaries.writeFinalCalls.length, 2);
  assert.ok(![...env.fileIndex.keys()].some(item => item.includes(requestId)));
  for (const [who, args] of [['openid-worker', saves[0]], ['openid-manager', saves[1]]]) {
    assert.equal((await env.call(who, args.action, args)).recovered, true);
  }
  assert.equal(correctionAudits(env).length, 2);
  const owner = await fx.open('openid-owner');
  await fx.see(owner, 'current', fx.read().media[0].id, 0x52);
  assert.match(owner.data.preview.label, /^录制时间 .* · 15 秒$/);
  await fx.see(owner, 'history', fx.correction()._id, 0x41);
  assert.equal(fx.read().media[0].durationSeconds, 15);
  t.diagnostic(JSON.stringify({ project: fx.projectId, record: fx.recordId, request: requestId,
    correction: fx.correction()._id, before: fx.original.media[0].id, current: fx.read().media[0].id,
    successfulUploads: 1, replacementFinalizations: 1, version: 1, history: 1, audits: 2 }));
});

test('现场记录影像更正：停写和完工保留读取，跨项目、错岗、错版与旧确认拒绝', async () => {
  const env = setup();
  const fx = await correctionFixture(env, 'image');
  const { projectId, recordId } = fx, mediaId = fx.original.media[0].id;
  const media = { projectId, recordId, mediaId, mediaVersion: 0 };
  const invitation = await env.call('openid-manager', 'createInvitation', { projectId, role: '师傅', trades: ['水电'] });
  await env.call('openid-coworker', 'applyInvitation', { invitationCode: invitation.invitationCode });
  const coworker = (await env.call('openid-coworker', 'requestBindingNumber')).bindingNumber;
  await env.call('openid-manager', 'approveInvitation', { projectId, invitationId: invitation.invitationId, applicantNumber: coworker });
  assert.equal((await fx.open('openid-coworker')).data.view.canSubmit, false);
  const camera = { ...declaredFor('image'), source: 'camera' };
  const prepare = { projectId, correctionRecordId: recordId, mediaVersion: 0, replacedMediaId: mediaId,
    requestId: 'synthetic-non-author', declared: camera };
  await assert.rejects(env.call('openid-coworker', 'prepareSiteRecordCorrectionMedia', prepare), { code: 'NO_ACCESS' });
  await assert.rejects(env.call('openid-worker', 'prepareSiteRecordCorrectionMedia',
    { ...prepare, declared: { ...camera, source: 'album' } }), { code: 'BAD_INPUT' });
  await assert.rejects(env.call('openid-worker', 'saveSiteRecordCorrection', { projectId, recordId,
    requestId: 'synthetic-reused-original', mediaVersion: 0, operation: 'submit', reason: '故意复用原件', replacedMediaId: mediaId,
    replacement: { uploadId: mediaId, fileID: fx.original.media[0].fileID, declared: camera } }), { code: 'MEDIA_NOT_CONFIRMED' });
  assert.equal(Object.keys(env.db.data.media_assets).length, 3);
  assert.equal(correctionAudits(env).length, 0);
  const worker = await fx.select('换同位置补拍图');
  await worker.submit();
  assert.equal(worker.data.error, '');
  const row = fx.correction();
  const write = { projectId, recordId, requestId: 'synthetic-wrong-confirm', mediaVersion: 0,
    operation: 'confirm', correctionId: row._id };
  await assert.rejects(env.call('openid-owner', 'saveSiteRecordCorrection', write), { code: 'NO_ACCESS' });
  const other = await env.call('openid-owner', 'createProject', { name: '虚构测试·第二项目' });
  await assert.rejects(env.call('openid-owner', 'getSiteRecordMediaAccess', { ...media, projectId: other.projectId }), { code: 'NO_ACCESS' });
  await assert.rejects(env.call('openid-owner', 'getSiteRecordMediaAccess', { ...media, recordId: 'sr_synthetic_other_record' }), { code: 'NO_ACCESS' });
  await assert.rejects(env.call('openid-owner', 'getSiteRecordMediaAccess', { ...media, mediaVersion: 1 }), { code: 'NO_ACCESS' });
  await env.call('openid-owner', 'setSiteRecordWriteMode', { projectId, mode: 'maintenance' });
  const maintenance = await fx.open('openid-manager');
  assert.equal(maintenance.data.view.canConfirm, false);
  assert.match(maintenance.data.view.writable.reason, /停止写入/);
  await fx.see(maintenance, 'current', mediaId, 0x41);
  assert.equal(correctionAudits(env).length, 1);
  await assert.rejects(env.call('openid-manager', 'saveSiteRecordCorrection', write), { code: 'SITE_RECORD_NOT_WRITABLE' });
  await env.call('openid-owner', 'setSiteRecordWriteMode', { projectId, mode: 'ready' });
  const manager = await fx.open('openid-manager');
  await manager.confirm();
  assert.equal(fx.read().mediaVersion, 1);
  await assert.rejects(env.call('openid-manager', 'saveSiteRecordCorrection', write), { code: 'SITE_CORRECTION_CONFLICT' });
  await assert.rejects(env.call('openid-owner', 'getSiteRecordMediaAccess', { ...media, mediaId: row.replacement.id }), { code: 'NO_ACCESS' });
  const member = Object.values(env.db.data.project_members).find(item =>
    item.projectId === projectId && item.userId === fx.ids.managerUserId);
  await env.db.collection('project_members').doc(member._id).update({ data: { status: 'exited' } });
  await assert.rejects(env.call('openid-manager', 'getSiteRecordCorrections', { projectId, recordId }), { code: 'NO_ACCESS' });
  await assert.rejects(env.call('openid-manager', 'getSiteRecordMediaAccess', media), { code: 'NO_ACCESS' });
  await env.db.collection('projects').doc(projectId).update({ data: { status: 'completed' } });
  const archived = await fx.open('openid-worker');
  assert.equal(archived.data.view.writable.allowed, false);
  assert.equal(archived.data.view.canSubmit, false);
  await fx.see(archived, 'history', row._id, 0x42);
  await assert.rejects(env.call('openid-worker', 'prepareSiteRecordCorrectionMedia',
    { ...prepare, requestId: 'synthetic-archive-prepare', mediaVersion: 1 }), { code: 'NO_ACCESS' });
  assert.equal(correctionAudits(env).length, 2);
  assert.equal(env.storage.uploadCalls.length, 4);
});

test('源码观察：双端媒体规则一致，真实配置默认关闭，云存储适配明确为平台边界', () => {
  resetModules();
  const front = require('../miniprogram/utils/site-media');
  const proof = require('../miniprogram/config/site-record-proof');
  const entryProof = require('../miniprogram/config/schedule-entry-proof');
  const mvpProof = require('../miniprogram/config/schedule-mvp-check-proof');
  assert.deepEqual(front.MEDIA_RULES, backendMedia.MEDIA_RULES, '前端与服务端规则常量必须逐字段一致');
  assert.equal(proof.enabled, false);
  assert.deepEqual(proof.allowedProjectIds, []);
  assert.equal(entryProof.enabled, false);
  assert.deepEqual(entryProof.allowedProjectIds, []);
  assert.equal(mvpProof.enabled, false);
  const adapter = fs.readFileSync(path.join(__dirname, '../cloudfunctions/memberAccess/site-media-service.js'), 'utf8');
  assert.ok(adapter.includes('getTempFileURL'), '运行时适配只使用官方 SDK 能力');
  assert.ok(!adapter.includes('require(\'@'), '不得引入新依赖');
  assert.ok(front.photoWatermarkText('2026-11-04 09:30:00').includes('拍摄时间'));
  assert.ok(front.videoTimeText('2026-11-04 09:30:00', 15).includes('录制时间'));
});

test('云端默认关闭零请求：record/project 云模式不发任何云调用', async () => {
  const env = setup();
  const ids = await seed(env);
  resetModules(); // 保持真实 site-record-proof 关闭
  const recordPage = loadPage('record/record.js');
  recordPage.onLoad({ projectId: ids.projectId, mode: 'site' });
  await wait();
  const projectPage = loadPage('project/project.js');
  projectPage.onLoad({ id: ids.projectId, mode: 'site' });
  projectPage.onShow();
  await wait();
  assert.equal(env.calls.length, 0, '默认关闭时零请求');
  assert.equal(recordPage.data.project, null);
  assert.equal(projectPage.data.project, null);
  assert.equal(projectPage.data.siteRecordsEnabled, false);
});

// ==================== 正向：3 照片 / 1 视频 ====================

test('模拟12月8日开工：普通项目师傅发布拆改首条记录，管家重进见原安排与三图', async t => {
  const instant = new Date('2026-12-08T02:00:00Z');
  t.mock.timers.enable({apis:['Date'], now:instant.getTime()});
  const env = setup({now:() => instant});
  const ids = await seed(env, {trade:'拆改', stage:'拆改', startDate:'2026-12-08',
    endDate:'2026-12-10', content:'全屋墙体拆改'});
  const context = () => env.call('openid-worker','getSiteRecordContext',{projectId:ids.projectId});
  assert.equal((await context()).todayUpdated, false);
  const page = await readyRecordPage(env, ids);
  for (let i = 0; i < 3; i++) env.queueFile({contentByte:0x41+i});
  await fillAndCapture(page, 'image', 3);
  page.setData({location:'全屋', note:'合成演练：首日进场记录'});
  await page.submit();
  await wait(80);
  assert.equal(page.completed, true, page.data.submitError);
  const rows = Object.values(env.db.data.site_records || {});
  assert.equal(rows.length, 1);
  const record = rows[0];
  assert.equal(record.date,'2026-12-08');
  assert.equal(record.publishedAt,instant.toISOString());
  assert.equal(record.location,'全屋');
  assert.equal(record.scheduleSnapshot.scheduleId,ids.scheduleId);
  assert.equal(record.scheduleSnapshot.version,1);
  assert.equal(record.scheduleSnapshot.content,'全屋墙体拆改');
  assert.equal(record.scheduleSnapshot.expectedDate,'2026-12-10');
  assert.equal(record.media.length,3);
  assert.equal((await context()).todayUpdated,true);
  env.setOpenid('openid-manager');
  const view = loadPage('project/project.js');
  view.onLoad({id:ids.projectId, mode:'site'});
  await view.refreshSiteRecords(view.epoch);
  assert.equal(view.data.siteRecords.length,1);
  assert.equal(view.data.siteRecords[0].id,record._id);
  await view.loadMedia({currentTarget:{dataset:{record:record._id}}});
  assert.equal(view.data.siteRecords[0].mediaRows.filter(row=>row.url).length,3);
  assert.equal(env.storage.uploadCalls.length,3);
  assert.equal(Object.values(env.db.data.site_record_receipts || {}).length,1);
  assert.equal(Object.values(env.db.data.audit_events).filter(row=>row.action==='publishSiteRecord').length,1);
});

if (process.env.TEAM_TRIAL_RECORD_CHECK === '1') {
  const projectId = 'p_' + '4'.repeat(32);
  const candidateRoot = path.resolve(process.env.TEAM_TRIAL_RECORD_CANDIDATE ||
    path.join(__dirname, '../../artifacts/team-trial-record-local-20261207'), 'miniprogram');
  const wxUser = who => 'u_' + sha256(Buffer.from(`${APPID}:${who}`)).slice(0, 40);
  const worker = 'openid-pilot-demolition', manager = 'openid-pilot-manager', owner = 'openid-pilot-owner';
  const start = Date.parse('2026-12-08T02:00:00Z');

  async function pilotOpening(t, restDays = [], controlled = false, fixture = {}) {
    const projectId = fixture.projectId || 'p_' + '4'.repeat(32);
    let instant = start;
    if (!fixture.phone) t.mock.timers.enable({ apis: ['Date'], now: instant });
    const siteRecord = { enabled: true, writeEnabled: true, date: '2026-12-08', endsAtMs: start + 4 * 3600000 };
    if (controlled) siteRecord.controlledPhotos = true;
    let previewRoot = controlled ? path.join(fixture.candidate || process.env.TEAM_TRIAL_PHOTO_CANDIDATE, 'miniprogram') : candidateRoot;
    const env = setup({ phone: fixture.phone, now: () => new Date(instant), pilotAdmission: { enabled: true, projectId, ownerUserId: wxUser(owner), siteRecord } });
    const priorApp = global.getApp;
    global.getApp = () => ({ globalData: { cloudReady: true } });
    t.after(() => { global.getApp = priorApp; });
    for (const who of [owner, manager, worker]) await env.membershipService.execute(
      { action: 'identify' }, { APPID, OPENID: who, ENV: TARGET_ENV });
    await env.db.collection('app_admins').add({ data: { _id: 'primary', userId: wxUser(owner), status: 'active' } });
    const memberCall = (who, action, body = {}) => env.membershipService.execute({ action: 'pilot:' + action,
      expectedActor: wxUser(who), ...body }, { APPID, OPENID: who, ENV: TARGET_ENV });
    assert.equal((await memberCall(owner, 'createProject', { name: '虚构测试 · 首个试点开工记录' })).projectId, projectId);
    const binding = await memberCall(manager, 'requestBindingNumber');
    await memberCall(owner, 'assignManager', { projectId, bindingNumber: binding.bindingNumber });
    const invitation = await memberCall(manager, 'createInvitation', { projectId, role: '师傅', trades: ['拆改'] });
    await memberCall(worker, 'applyInvitation', { invitationCode: invitation.invitationCode });
    const applicant = await memberCall(worker, 'requestBindingNumber');
    await memberCall(manager, 'approveInvitation', { projectId, invitationId: invitation.invitationId, applicantNumber: applicant.bindingNumber });
    // 与此前制品相同的停写排工服务，在此 SDK 上走真实创建事务，无预置安排。
    const project = () => env.db.data.projects[projectId];
    const schedule = require('../cloudfunctions/memberAccess/schedule-service').createScheduleService(env.db, {
      now: () => new Date(instant), AppError: require('../cloudfunctions/memberAccess/service').AppError,
      pilot: { projectId, writeEnabled: () => true, maintenanceEpoch: () => 3 },
      audit: (tx, user, role, action, pid, subject, before, after) => tx.collection('audit_events').add({ data: {
        _id: 'synthetic-pilot-opening-schedule-audit', actorUserId: user._id, actorRole: role, action, projectId: pid, subject, before, after
      } })
    });
    const planned = await schedule.createSchedule(projectId, 'synthetic-opening-schedule', {
      stage: '拆改', trade: '拆改', workerUserId: wxUser(worker), startDate: '2026-12-08', endDate: '2026-12-10',
      expectedDate: '2026-12-10', restDays, content: '全屋墙体拆改'
    }, { role: '管家', user: { _id: wxUser(manager) } });
    let config = require(path.join(previewRoot, 'app.json'));
    assert.deepEqual(config.pages, ['pages/access/access', 'pages/schedule/schedule', 'pages/record/record']);
    const openingPage = route => {
      const filename = path.resolve(previewRoot, 'pages', route);
      return loadPage(route, { source: fs.readFileSync(filename, 'utf8'), requirePage: require('node:module').createRequire(filename) });
    };
    const navigate = () => new URL(env.ui.filter(item => item.type === 'navigate').at(-1).url, 'https://synthetic.local');
    const schedulePage = async who => {
      env.setOpenid(who);
      const home = openingPage('access/access.js'); home.onLoad(); await home.onShow();
      assert.deepEqual(Array.from(home.data.projects, row => row.id), [projectId]);
      await home.selectProject({ currentTarget: { dataset: { id: projectId } } });
      home.openPilotSchedule();
      const route = navigate();
      assert.equal(route.pathname, '/pages/schedule/schedule');
      const page = openingPage('schedule/schedule.js'); page.onLoad(Object.fromEntries(route.searchParams)); await page.onShow();
      return page;
    };
    const loadRecord = async route => {
      assert.equal(route.pathname, '/pages/record/record');
      const page = openingPage('record/record.js'); page.onLoad(Object.fromEntries(route.searchParams)); await wait();
      return page;
    };
    const recordPage = async (schedulePage, review = false) => {
      const before = env.ui.length;
      schedulePage.openPilotRecord({ currentTarget: { dataset: review ? { review: '1' } : {} } });
      assert.equal(env.ui.length, before + 1);
      return loadRecord(navigate());
    };
    return { ...env, planned, project, siteRecord, schedulePage, recordPage, openingPage, loadRecord,
      useCandidate(directory) {
        previewRoot = path.resolve(directory, 'miniprogram');
        config = require(path.join(previewRoot, 'app.json'));
      },
      setTime(time) { instant = time; t.mock.timers.setTime(instant); } };
  }

  if (process.env.TEAM_TRIAL_OLD_PROJECT_CANDIDATE) test('草稿共存：旧版异项目草稿存在时发布三图并找回原笔', async t => {
    const oldProject = 'p_' + '5'.repeat(32);
    const old = await pilotOpening(t, [], true, { projectId: oldProject, candidate: process.env.TEAM_TRIAL_OLD_PROJECT_CANDIDATE });
    const oldWx = wx;
    const oldPage = await old.recordPage(await old.schedulePage(worker));
    for (let i = 0; i < 3; i++) old.queueFile({ path: 'wxfile://synthetic-old-project-' + i, contentByte: 77 + i });
    await fillAndCapture(oldPage, 'image', 3);
    const legacy = {
      schema: 'site-record-draft/2', envId: TARGET_ENV, userId: wxUser(worker), projectId: oldProject,
      requestId: oldPage.requestId, scheduleId: old.planned.scheduleId, scheduleVersion: 1,
      location: '厨房', note: '合成旧项目原施工记录', media: oldPage.data.media, uploads: [],
      state: 'failed', publishSent: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    const original = JSON.stringify(legacy);
    old.drafts.set(DRAFT_KEY, original);
    oldPage.onUnload();

    const f = await pilotOpening(t, [], true, { phone: old });
    wx.arrayBufferToBase64 = bytes => Buffer.from(bytes).toString('base64');
    wx.cloud.uploadFile = async () => assert.fail('不应直传');
    const page = await f.recordPage(await f.schedulePage(worker));
    assert.notEqual(page.requestId, legacy.requestId);
    for (let i = 0; i < 3; i++) f.queueFile({ path: 'wxfile://synthetic-new-project-' + i, contentByte: 65 + i });
    await fillAndCapture(page, 'image', 3);
    f.dropPublishOnce();
    await page.submit();
    assert.equal(page.data.draftLocked, true, page.data.submitError);
    page.onUnload();
    f.siteRecord.writeEnabled = false;
    const plan = await f.schedulePage(worker);
    assert.deepEqual([plan.data.recordEntry, plan.data.recordReview], [false, true]);
    const review = await f.recordPage(plan, true);
    assert.equal(review.requestId, page.requestId);
    const beforeReview = f.calls.length;
    await review.submit();
    assert.equal(review.completed, true, review.data.submitError);
    assert.deepEqual(f.calls.slice(beforeReview).map(call => call.data.action), ['pilot:getSiteRecordReceipt']);
    const [row] = Object.values(f.db.data.site_records);
    assert.deepEqual([Object.keys(f.db.data.site_records).length, Object.keys(f.db.data.site_record_receipts).length,
      Object.values(f.db.data.audit_events).filter(row => row.action === 'publishSiteRecord').length,
      row.requestId, row.media.length, f.storage.uploadCalls.length], [1, 1, 1, page.requestId, 3, 3]);
    const view = await f.schedulePage(manager);
    assert.equal(view.data.pilotRecords[0].id, row._id);
    assert.equal(view.data.pilotReport.doneCount, 1);
    for (const media of row.media) await view.openPilotRecordMedia({ currentTarget: { dataset: { recordId: row._id, mediaId: media.id } } });
    assert.equal(f.ui.filter(item => item.type === 'preview').length, 3);
    assert.equal(f.drafts.get(DRAFT_KEY), original);
    for (const [index, item] of legacy.media.entries()) {
      assert.equal(old.fileIndex.get(item.path).contentByte, 77 + index);
    }

    global.wx = oldWx;
    const reopened = await old.recordPage(await old.schedulePage(worker));
    assert.equal(reopened.requestId, legacy.requestId);
    assert.deepEqual([reopened.data.location, reopened.data.note, Array.from(reopened.data.images, item => item.path), reopened.data.canFinishDraft],
      [legacy.location, legacy.note, Array.from(legacy.media, item => item.path), true]);
    // 另一账号从同一项目进入时不还原旧原文或照片。
    old.setOpenid(manager);
    const managerPage = await old.loadRecord(new URL('/pages/record/record?mode=site&projectId=' + oldProject, 'https://synthetic.local'));
    assert.deepEqual([managerPage.data.location, managerPage.data.note, managerPage.data.images.length], ['', '', 0]);
    assert.equal(old.drafts.get(DRAFT_KEY), original);
    t.diagnostic(JSON.stringify({ evidence: '异项目三图', records: 1, receipts: 1, publishAudits: 1, receiptReads: 1,
      previews: 3, recordId: row._id, requestId: row.requestId, oldRequestId: legacy.requestId,
      oldPhotos: reopened.data.images.length, oldState: JSON.parse(old.drafts.get(DRAFT_KEY)).state, legacyUnchanged: true }));
  });

  if (process.env.TEAM_TRIAL_DAILY_PHOTO_CANDIDATE) test('按日受控三图：同一排工保留旧首日并发布第二天', async t => {
    const f = await pilotOpening(t, [], true);
    wx.arrayBufferToBase64 = bytes => Buffer.from(bytes).toString('base64');
    wx.cloud.uploadFile = async () => assert.fail('不应直传');
    let page = await f.recordPage(await f.schedulePage(worker));
    for (let i = 0; i < 3; i++) f.queueFile({ contentByte: 65 + i });
    await fillAndCapture(page, 'image', 3);
    page.setData({ location: '全屋', note: '合成首日旧式报工' });
    f.dropPublishOnce();
    await page.submit();
    assert.equal(page.data.draftLocked, true, page.data.submitError);
    const oldRequestId = page.requestId;
    const firstPayload = f.calls.find(item => item.data.action === 'pilot:publishSiteRecord').data;
    const first = structuredClone(f.db.data);
    assert.equal(first.projects[projectId].pilotOpeningPhotoRequest, oldRequestId);
    assert.deepEqual([Object.keys(first.site_records).length, Object.keys(first.media_assets).length,
      Object.keys(first.site_record_receipts).length], [1, 3, 1]);
    page.onUnload();
    f.siteRecord.dailyPhotos = true;
    f.useCandidate(process.env.TEAM_TRIAL_DAILY_PHOTO_CANDIDATE);
    const { uploadId, declared } = firstPayload.media[0];
    const oldPhoto = first.media_assets[uploadId];
    const base = { projectId, scheduleId: f.planned.scheduleId, scheduleVersion: 1, trade: '拆改',
      requestId: 'synthetic-extra-first-day', photoSlot: 0, declared, photoDigest: oldPhoto.photoDigest };
    await assert.rejects(f.call(worker, 'pilot:prepareSiteMediaUpload', { ...base, businessDate: '2026-12-08' }), { code: 'BAD_INPUT' });
    f.siteRecord.date = '2026-12-09';
    f.siteRecord.endsAtMs = start + 86400000 + 4 * 3600000;
    f.setTime(Date.parse('2026-12-08T15:59:59.999Z'));
    await assert.rejects(f.call(worker, 'pilot:prepareSiteMediaUpload', { ...base, businessDate: '2026-12-09' }), { code: 'SCHEDULE_NOT_ACTIVE_TODAY' });
    f.setTime(start + 86400000);
    const oldReceive = { ...base, requestId: oldRequestId, uploadId,
      photoBase64: Buffer.alloc(declared.bytes, 65).toString('base64') };
    const oldPage = await f.recordPage(await f.schedulePage(worker));
    assert.deepEqual([oldPage.requestId, oldPage.data.reviewOnly], [oldRequestId, true]);
    const oldCalls = f.calls.length;
    await oldPage.submit();
    assert.equal(oldPage.completed, true, oldPage.data.submitError);
    assert.deepEqual(f.calls.slice(oldCalls).map(item => item.data.action), ['pilot:getSiteRecordReceipt']);
    oldPage.onUnload();
    await assert.rejects(f.call(worker, 'pilot:receiveSiteRecordPhoto', oldReceive), { code: 'SCHEDULE_NOT_ACTIVE_TODAY' });
    await assert.rejects(f.call(worker, 'pilot:receiveSiteRecordPhoto', { ...oldReceive, businessDate: '2026-12-09' }),
      { code: 'MEDIA_DECLARATION_MISMATCH' });
    assert.deepEqual(f.db.data, first);
    const before = await f.schedulePage(manager);
    assert.deepEqual([before.data.pilotReport.date, before.data.pilotReport.doneCount, before.data.pilotReport.pendingCount], ['2026-12-09', 0, 1]);
    page = await f.recordPage(await f.schedulePage(worker));
    for (let i = 0; i < 3; i++) f.queueFile({ contentByte: 75 + i });
    await fillAndCapture(page, 'image', 3);
    page.setData({ location: '厨房', note: '合成第二天报工' });
    f.dropPublishOnce();
    await page.submit();
    assert.equal(page.data.draftLocked, true, page.data.submitError);
    const current = JSON.parse(f.drafts.get(DRAFT_KEY));
    assert.deepEqual([current.requestId, current.businessDate, current.publishPayload.businessDate],
      [page.requestId, '2026-12-09', '2026-12-09']);
    const rows = Object.values(f.db.data.site_records);
    assert.deepEqual(rows.map(row => row.date).sort(), ['2026-12-08', '2026-12-09']);
    const second = rows.find(row => row.date === '2026-12-09');
    assert.equal(second.requestId, page.requestId);
    assert.equal(second.scheduleId, f.planned.scheduleId);
    assert.deepEqual([Object.keys(f.db.data.site_records).length, Object.keys(f.db.data.media_assets).length,
      Object.keys(f.db.data.site_record_receipts).length,
      Object.values(f.db.data.audit_events).filter(row => row.action === 'publishSiteRecord').length], [2, 6, 2, 2]);
    for (const collection of ['site_records', 'media_assets', 'site_record_receipts', 'audit_events']) {
      for (const [id, original] of Object.entries(first[collection])) assert.deepEqual(f.db.data[collection][id], original);
    }
    assert.equal(f.project().pilotOpeningPhotoRequest, oldRequestId);
    assert.equal(new Set(rows.flatMap(row => row.media.map(item => item.id))).size, 6);
    for (const [row, valueBase] of [[rows.find(row => row.date === '2026-12-08'), 65], [second, 75]]) {
      for (const [index, media] of row.media.entries()) {
        const ledger = f.db.data.media_assets[media.id];
        assert.equal(ledger.recordId, row._id);
        assert.equal(media.contentSha256, sha256(Buffer.alloc(media.bytes, valueBase + index)));
      }
    }
    const after = await f.schedulePage(manager);
    assert.deepEqual([after.data.pilotReport.date, after.data.pilotReport.doneCount, after.data.pilotReport.pendingCount],
      ['2026-12-09', 1, 0]);
    page.onUnload();
    f.setTime(f.siteRecord.endsAtMs);
    const frozen = structuredClone(f.db.data);
    const verify = await f.recordPage(await f.schedulePage(worker), true);
    assert.equal(verify.requestId, current.requestId);
    const beforeCalls = f.calls.length, beforeUploads = f.storage.uploadCalls.length;
    await verify.submit();
    assert.equal(verify.completed, true, verify.data.submitError);
    assert.deepEqual(f.calls.slice(beforeCalls).map(row => row.data.action), ['pilot:getSiteRecordReceipt']);
    assert.equal(f.storage.uploadCalls.length, beforeUploads);
    assert.deepEqual(f.db.data, frozen);
    const replay = await f.call(worker, 'pilot:publishSiteRecord', { ...current.publishPayload, projectId });
    assert.deepEqual([replay.recordId, replay.readOnly], [second._id, true]);

    const { mainFromZip } = require('./team-trial-zip-fixture.cjs');
    const runtimeEnv = process.env.TCB_ENV;
    process.env.TCB_ENV = TARGET_ENV;
    t.after(() => { if (runtimeEnv === undefined) delete process.env.TCB_ENV; else process.env.TCB_ENV = runtimeEnv; });
    const reader = mainFromZip(process.env.TEAM_TRIAL_DAILY_PHOTO_READ_ZIP, {
      init() {}, database: () => f.db, getWXContext: f.wxContext,
      async getTempFileURL({ fileList }) {
        return { fileList: await Promise.all(fileList.map(async ({ fileID, maxAge }) => {
          const link = await f.storage.createTempURL({ fileID, maxAgeSeconds: maxAge });
          return { fileID, status: 0, tempFileURL: link.url };
        })) };
      }
    });
    const port = wx.cloud.callFunction;
    wx.cloud.callFunction = async args => {
      assert.equal(args.name, 'memberAccess');
      return { result: await reader(args.data) };
    };
    f.useCandidate(process.env.TEAM_TRIAL_DAILY_PHOTO_READ_CANDIDATE);
    const readPage = await f.schedulePage(manager);
    const expectedLinks = [];
    for (const date of ['2026-12-08', '2026-12-09']) {
      await readPage.changePilotRecordDate({ detail: { value: date } });
      const [record] = rows.filter(row => row.date === date);
      assert.deepEqual(Array.from(readPage.data.pilotRecords, row => row.id), [record._id]);
      for (const photo of record.media) {
        expectedLinks.push(photo.finalFileID);
        await readPage.openPilotRecordMedia({ currentTarget: { dataset: { recordId: record._id, mediaId: photo.id } } });
      }
    }
    wx.cloud.callFunction = port;
    assert.deepEqual(f.storage.tempCalls.map(link => link.fileID), expectedLinks);
    assert.equal(f.ui.filter(item => item.type === 'preview').length, 6);
    assert.deepEqual(f.db.data, frozen);
    t.diagnostic(JSON.stringify({ check: '第二工作日', days: rows.map(row => ({ id: row._id, date: row.date,
      media: row.media.map(item => ({ id: item.id, sha256: item.contentSha256 })) })), newCounts: [1, 3, 1, 1],
      dayTwoTrades: ['pending', 'updated'], oldDayReceiptReads: 1, receiptReads: 1, readOnlyPreviews: 6, dayOnePreserved: true }));
  });

  if (process.env.TEAM_TRIAL_DAILY_PHOTO_CANDIDATE) test('按日受控三图：并发占用、资格变更和原许可到期不新增收件', async t => {
    const f = await pilotOpening(t, ['2026-12-10'], true);
    f.siteRecord.dailyPhotos = true;
    f.siteRecord.date = '2026-12-09';
    f.setTime(start + 86400000);
    f.siteRecord.endsAtMs = start + 86400000 + 4 * 3600000;
    const declared = { mediaType: 'image', contentType: 'image/jpeg', bytes: 8,
      capturedAt: '2026-12-09 10:00:00', durationSeconds: 0 };
    const bytes = Buffer.alloc(8, 65);
    const base = { projectId, scheduleId: f.planned.scheduleId, scheduleVersion: 1, trade: '拆改',
      businessDate: '2026-12-09', photoSlot: 0, photoDigest: sha256(bytes), declared };
    const ids = ['synthetic-race-a', 'synthetic-race-b'];
    const prepare = (requestId, other = {}) => f.call(worker, 'pilot:prepareSiteMediaUpload', { ...base, requestId, ...other });
    await assert.rejects(prepare(ids[0], { photoSlot: 1 }), { code: 'BAD_INPUT' });
    const raced = await Promise.allSettled(ids.map(id => prepare(id)));
    assert.equal(raced.filter(value => value.status === 'fulfilled').length, 1);
    const winnerIndex = raced.findIndex(value => value.status === 'fulfilled');
    const winning = raced[winnerIndex].value;
    const winner = ids[winnerIndex], loser = ids[1 - winnerIndex];
    assert.equal((await prepare(winner)).uploadId, winning.uploadId);
    await assert.rejects(prepare(loser), { code: 'BAD_INPUT' });
    await assert.rejects(prepare(loser, { photoSlot: 1 }), { code: 'BAD_INPUT' });
    await assert.rejects(prepare(winner, { projectId: 'p_' + '8'.repeat(32) }), { code: 'NO_ACCESS' });
    await assert.rejects(prepare(winner, { businessDate: '2026-12-08' }), { code: 'SCHEDULE_NOT_ACTIVE_TODAY' });

    const receipt = { ...base, requestId: winner, uploadId: winning.uploadId, photoBase64: bytes.toString('base64') };
    const receive = () => f.call(worker, 'pilot:receiveSiteRecordPhoto', receipt);
    const key = Object.keys(f.db.data.project_members).find(id => f.db.data.project_members[id].userId === wxUser(worker));
    const member = structuredClone(f.db.data.project_members[key]);
    f.db.data.project_members[key].status = 'left';
    await assert.rejects(receive(), { code: 'NO_ACCESS' });
    f.db.data.project_members[key] = member;
    const schedule = f.db.data.schedules[f.planned.scheduleId];
    schedule.workerUserId = wxUser(manager);
    await assert.rejects(receive(), { code: 'NO_ACCESS' });
    schedule.workerUserId = wxUser(worker);
    f.db.beforeWork = async () => {
      f.db.beforeWork = null;
      f.setTime(f.siteRecord.endsAtMs);
    };
    await assert.rejects(receive(), { code: 'SITE_RECORD_NOT_WRITABLE' });
    assert.equal(f.storage.uploadCalls.length, 0);
    assert.equal(f.db.data.media_assets[winning.uploadId].photoDelivery, 'prepared');
    f.siteRecord.date = '2026-12-10';
    f.siteRecord.endsAtMs += 86400000;
    f.setTime(start + 2 * 86400000);
    await assert.rejects(receive(), { code: 'SCHEDULE_NOT_ACTIVE_TODAY' });
    await assert.rejects(prepare(winner, { businessDate: '2026-12-10' }), { code: 'SCHEDULE_NOT_ACTIVE_TODAY' });
    assert.deepEqual([Object.keys(f.db.data.media_assets).length, f.storage.uploadCalls.length,
      Object.keys(f.db.data.site_records || {}).length], [1, 0, 0]);
    t.diagnostic(JSON.stringify({ check: '并发与保护', acceptedRequests: 1, distinctRequestDenied: true,
      ownerAndMembershipChangeDenied: true, cutoffAndOldPermitDenied: true, restDayDenied: true,
      preparedRows: 1, receipts: 0, uploads: 0, records: 0 }));
  });

  if (process.env.TEAM_TRIAL_PHOTO_CANDIDATE) test('受控三图：手机直传关闭时师傅发布，停写后管家重进逐图查看', async t => {
    const f = await pilotOpening(t, [], true);
    wx.arrayBufferToBase64 = bytes => Buffer.from(bytes).toString('base64');
    let direct = 0;
    wx.cloud.uploadFile = async () => { direct++; throw Error('direct upload denied'); };
    let page = await f.recordPage(await f.schedulePage(worker));
    for (let i = 0; i < 3; i++) f.queueFile({ contentByte: 65 + i });
    await fillAndCapture(page, 'image', 3);
    page.setData({ location: '全屋', note: '本地三图开工核对' });
    const requestId = page.requestId;
    const call = wx.cloud.callFunction;
    wx.cloud.callFunction = args => {
      if (args.data.action === 'pilot:prepareSiteMediaUpload' && args.data.photoSlot === 1) {
        throw Error('network interruption before second permit');
      }
      return call(args);
    };
    await page.submit();
    assert.equal(f.storage.uploadCalls.length, 1);
    wx.cloud.callFunction = call;
    page.onUnload();
    page = await f.recordPage(await f.schedulePage(worker));
    assert.equal(page.requestId, requestId);
    f.dropPublishOnce();
    await page.submit();
    assert.equal(page.data.draftLocked, true, page.data.submitError);
    page.onUnload();
    f.siteRecord.writeEnabled = false;
    const review = await f.recordPage(await f.schedulePage(worker), true);
    await review.submit();
    assert.equal(review.completed, true, review.data.submitError);
    assert.equal(f.calls.filter(e => e.data.action === 'pilot:publishSiteRecord').length, 1);
    assert.equal(f.calls.filter(e => e.data.action === 'pilot:getSiteRecordReceipt').length, 1);
    const records = Object.values(f.db.data.site_records);
    assert.equal(records.length, 1);
    const [row] = records;
    assert.equal(row.location, '全屋');
    assert.equal(row.note, '本地三图开工核对');
    assert.equal(row.scheduleSnapshot.scheduleId, f.planned.scheduleId);
    assert.equal(row.requestId, requestId);
    assert.equal(row.media.length, 3);
    for (const [i, media] of row.media.entries()) assert.equal(media.contentSha256, sha256(Buffer.alloc(media.bytes, 65 + i)));
    assert.equal(Object.keys(f.db.data.site_record_receipts).length, 1);
    assert.equal(Object.values(f.db.data.audit_events).filter(e => e.action === 'publishSiteRecord').length, 1);
    assert.equal(direct, 0);
    assert.equal(f.storage.uploadCalls.length, 3);
    f.siteRecord.writeEnabled = false;
    const view = await f.schedulePage(manager);
    assert.equal(view.data.pilotRecords[0].id, row._id);
    assert.equal(view.data.pilotReport.doneCount, 1);
    for (const media of row.media) await view.openPilotRecordMedia({ currentTarget: { dataset: { recordId: row._id, mediaId: media.id } } });
    assert.equal(f.storage.tempCalls.length, 3);
  });

  if (process.env.TEAM_TRIAL_PHOTO_CANDIDATE) test('受控三图：同槽复用、越界拒绝和到期拒收', async t => {
    const f = await pilotOpening(t, [], true);
    const body = { projectId, scheduleId: f.planned.scheduleId, scheduleVersion: 1, trade: '拆改',
      requestId: 'sample-first', photoSlot: 0, photoDigest: sha256(Buffer.alloc(8, 65)),
      declared: { mediaType: 'image', contentType: 'image/jpeg', bytes: 8, capturedAt: '2026-12-08 10:00:00', durationSeconds: 0 } };
    const prepare = values => f.call(worker, 'pilot:prepareSiteMediaUpload', { ...body, ...values });
    const a = await prepare({});
    assert.equal((await prepare({})).uploadId, a.uploadId);
    for (const values of [{ requestId: 'sample-other' }, { photoSlot: 3 }, { photoDigest: '0'.repeat(64) }]) {
      await assert.rejects(prepare(values));
    }
    const receive = (who, values) => f.call(who, 'pilot:receiveSiteRecordPhoto', { ...body, uploadId: a.uploadId,
      photoBase64: Buffer.alloc(8, 65).toString('base64'), ...values });
    await assert.rejects(receive(manager, {}));
    await assert.rejects(receive(worker, { projectId: 'p_2' }));
    await assert.rejects(receive(worker, { photoBase64: Buffer.alloc(8, 66).toString('base64') }));
    f.setTime(f.siteRecord.endsAtMs);
    await assert.rejects(receive(worker, {}));
    assert.equal(Object.keys(f.db.data.media_assets).length, 1);
    assert.equal(f.storage.uploadCalls.length, 0);
    assert.equal(Object.keys(f.db.data.site_records || {}).length, 0);
  });

  if (process.env.TEAM_TRIAL_PHOTO_CANDIDATE) test('受控三图：第二张回包未知时重进保留原笔和文件，不重复收件', async t => {
    const f = await pilotOpening(t, [], true);
    wx.arrayBufferToBase64 = bytes => Buffer.from(bytes).toString('base64');
    wx.cloud.uploadFile = async () => assert.fail('不应直传');
    let page = await f.recordPage(await f.schedulePage(worker));
    const other = await f.recordPage(await f.schedulePage(worker));
    assert.notEqual(other.requestId, page.requestId);
    for (let i = 0; i < 3; i++) f.queueFile({ contentByte: 80 + i });
    await fillAndCapture(other, 'image', 3);
    for (let i = 0; i < 3; i++) f.queueFile({ contentByte: 65 + i });
    await fillAndCapture(page, 'image', 3);
    const requestId = page.requestId;
    const call = wx.cloud.callFunction;
    let receives = 0;
    wx.cloud.callFunction = async args => {
      const result = await call(args);
      if (args.data.action === 'pilot:receiveSiteRecordPhoto' && ++receives === 2) throw Error('network timeout');
      return result;
    };
    await page.submit();
    assert.equal(receives, 2);
    const frozen = f.drafts.get(DRAFT_KEY);
    const original = JSON.parse(frozen);
    assert.deepEqual(original.uploads.map(row => row.status), ['confirmed', 'upload_unknown']);
    const calls = f.calls.length;
    await other.submit();
    assert.match(other.data.submitError, /原编号/);
    assert.equal(f.drafts.get(DRAFT_KEY), frozen);
    assert.equal(f.calls.length, calls);
    other.onUnload();
    page.onUnload();
    page = await f.recordPage(await f.schedulePage(worker));
    assert.equal(page.requestId, requestId);
    assert.equal(page.data.media.length, 3);
    assert.deepEqual(Array.from(page.data.media, item => item.path), original.media.map(item => item.path));
    assert.deepEqual(Array.from(page.data.uploads, item => item.status), ['confirmed', 'upload_unknown']);
    await page.submit();
    assert.equal(receives, 2);
    assert.equal(f.storage.uploadCalls.length, 2);
    assert.equal(f.calls.filter(e => e.data.action === 'pilot:publishSiteRecord').length, 0);
  });

  for (const video of [false, true]) test('试点开工日制品：' + (video ? '一段视频并核对原号' : '三图中断续交和管家回看'), async t => {
    const f = await pilotOpening(t);
    const before = await f.schedulePage(manager);
    assert.deepEqual([before.data.pilotReport.doneCount, before.data.pilotReport.pendingCount, before.data.pilotRecords.length], [0, 1, 0]);
    const plan = await f.schedulePage(worker);
    assert.equal(plan.data.recordEntry, true, plan.data.error);
    let page = await f.recordPage(plan);
    assert.deepEqual([page.data.schedule.id, page.data.schedule.content, page.data.schedule.expected, page.data.today],
      [f.planned.scheduleId, '全屋墙体拆改', '2026-12-10', '2026-12-08']);
    const requestId = page.requestId;
    const count = video ? 1 : 3;
    for (let i = 0; i < count; i++) f.queueFile({ contentByte: 65 + i });
    await fillAndCapture(page, video ? 'video' : 'image', count);
    page.setData({ location: '全屋', note: '合成演练：已完成当日拆改进展记录' });
    if (!video) {
      const deliver = wx.cloud.callFunction;
      let prepareAttempts = 0;
      wx.cloud.callFunction = async args => {
        if (args.data.action === 'pilot:prepareSiteMediaUpload' && ++prepareAttempts === 2) {
          throw new Error('synthetic network interruption before second photo permit');
        }
        return deliver(args);
      };
      await page.submit(); await wait(70);
      wx.cloud.callFunction = deliver;
      assert.equal(Object.keys(f.db.data.site_records || {}).length, 0);
      assert.equal(f.storage.uploadCalls.length, 1);
      const first = f.storage.uploadCalls[0].cloudPath;
      page.onUnload(); page = await f.recordPage(await f.schedulePage(worker));
      assert.equal(page.requestId, requestId);
      f.dropPublishOnce(); await page.submit(); await wait(70);
      assert.equal(page.data.draftLocked, true, page.data.submitError);
      page.onUnload(); page = await f.recordPage(await f.schedulePage(worker));
      assert.equal(page.requestId, requestId);
      await page.submit(); await wait(70);
      assert.equal(f.storage.uploadCalls.filter(call => call.cloudPath === first).length, 1);
    } else { await page.submit(); await wait(70); }
    assert.equal(page.completed, true, page.data.submitError);
    const [row] = Object.values(f.db.data.site_records);
    const saved = f.calls.filter(call => call.data.action === 'pilot:publishSiteRecord');
    assert.equal(saved.length, video ? 1 : 2);
    assert.ok(saved.every(call => call.data.requestId === requestId));
    const replay = await f.call(worker, saved[0].data.action, saved[0].data);
    assert.deepEqual([replay.recordId, replay.recovered], [row._id, true]);
    assert.equal(Object.values(f.db.data.site_records).length, 1);
    assert.equal(Object.values(f.db.data.site_record_receipts).length, 1);
    assert.equal(Object.values(f.db.data.audit_events).filter(row => row.action === 'publishSiteRecord').length, 1);
    assert.equal(row.requestId, requestId);
    assert.deepEqual([row.authorUserId, row.date, row.location, row.note, row.scheduleSnapshot.scheduleId, row.scheduleSnapshot.version],
      [wxUser(worker), '2026-12-08', '全屋', '合成演练：已完成当日拆改进展记录', f.planned.scheduleId, 1]);
    assert.equal(row.media.length, count);
    for (const [i, media] of row.media.entries()) {
      const asset = f.db.data.media_assets[media.id];
      assert.equal(asset.recordId, row._id);
      assert.equal(media.contentSha256, sha256(Buffer.alloc(media.bytes, 65 + i)));
    }
    f.siteRecord.writeEnabled = false;
    const view = await f.schedulePage(manager);
    assert.deepEqual([view.data.pilotReport.doneCount, view.data.pilotReport.pendingCount, view.data.pilotRecords[0].id], [1, 0, row._id]);
    assert.deepEqual(Array.from(view.data.pilotReport.trades, ({ trade, state }) => [trade, state]), [['拆改', 'updated']]);
    for (const media of row.media) await view.openPilotRecordMedia({ currentTarget: { dataset: { recordId: row._id, mediaId: media.id } } });
    assert.equal(f.storage.tempCalls.length, count);
    if (video) assert.ok(view.data.playingRecordMedia);
    else assert.equal(f.ui.filter(item => item.type === 'preview').length, 3);
    assert.deepEqual(['scheduleWriteMode', 'siteRecordWriteMode', 'issueWriteMode', 'stageAcceptanceWriteMode'].map(key => f.project()[key]), Array(4).fill('maintenance'));
    t.diagnostic(JSON.stringify({ projectId, scheduleId: f.planned.scheduleId, recordId: row._id, requestId,
      version: 1, publishCalls: saved.length, uploadAttempts: f.storage.uploadCalls.length, bound: count, links: count, todayUpdated: 1 }));
  });

  test('试点开工日制品：上传投递结果未知时，同页和重进保留原件且零重传', async t => {
    const f = await pilotOpening(t);
    const page = await f.recordPage(await f.schedulePage(worker));
    await fillAndCapture(page, 'image', 3);
    f.storage.failUploadAt = 1;
    await page.submit(); await wait(70);
    const draft = JSON.parse(f.drafts.get(DRAFT_KEY));
    assert.deepEqual(draft.uploads.map(item => item.status), ['confirmed', 'upload_unknown']);
    f.storage.failUploadAt = -1;
    await page.submit(); await wait(70);
    page.onUnload();
    const reopened = await f.recordPage(await f.schedulePage(worker));
    assert.equal(reopened.requestId, draft.requestId);
    await reopened.submit(); await wait(70);
    assert.match(reopened.data.submitError, /上传结果仍未知/);
    const held = JSON.parse(f.drafts.get(DRAFT_KEY));
    assert.deepEqual(held.uploads, draft.uploads);
    assert.equal(f.storage.uploadCalls.length, 2);
    assert.equal(Object.keys(f.db.data.site_records || {}).length, 0);
    assert.equal(f.calls.filter(call => call.data.action === 'pilot:publishSiteRecord').length, 0);
  });

  test('日常回看对照：次日两人读取昨天三图，今日待更新，隔离其他项目与退册成员', async t => {
    const f = await pilotOpening(t);
    const page = await f.recordPage(await f.schedulePage(worker));
    for (let i = 0; i < 3; i++) f.queueFile({ contentByte: 65 + i });
    await fillAndCapture(page, 'image', 3);
    await page.submit();
    assert.equal(page.completed, true, page.data.submitError);
    const [record] = Object.values(f.db.data.site_records);
    f.siteRecord.writeEnabled = false;
    f.setTime(Date.parse('2026-12-08T16:00:00Z')); // 北京时间 12 月 9 日零点
    const before = structuredClone(f.db.data);
    for (const who of [manager, worker]) {
      const view = await f.schedulePage(who);
      assert.deepEqual(Array.from(view.data.pilotRecords, r => [r.id, r.date]), [[record._id, '2026-12-08']]);
      if (who === manager) {
        assert.equal(view.data.pilotReport.date, '2026-12-09');
        assert.deepEqual(Array.from(view.data.pilotReport.trades, r => [r.trade, r.state]), [['拆改', 'pending']]);
      }
      const previews = f.ui.filter(e => e.type === 'preview').length;
      for (const media of record.media) await view.openPilotRecordMedia({ currentTarget: { dataset: { recordId: record._id, mediaId: media.id } } });
      assert.equal(f.ui.filter(e => e.type === 'preview').length - previews, 3);
    }
    assert.deepEqual(f.db.data, before);
    const outsider = 'synthetic-other-site-worker';
    await f.membershipService.execute({ action: 'identify' }, { APPID, OPENID: outsider, ENV: TARGET_ENV });
    const member = Object.values(f.db.data.project_members).find(r => r.projectId === projectId && r.userId === wxUser(worker));
    const otherId = 'p_' + '5'.repeat(32);
    f.db.data.projects[otherId] = { ...f.project(), _id: otherId };
    const otherMemberId = 'm_' + sha256(Buffer.from(otherId + ':' + wxUser(outsider))).slice(0, 40);
    f.db.data.project_members[otherMemberId] = { ...member, _id: otherMemberId, projectId: otherId, userId: wxUser(outsider) };
    for (const who of [outsider, worker]) {
      if (who === worker) member.status = 'left';
      const links = f.storage.tempCalls.length;
      for (const action of ['listSiteRecords', 'getSiteRecordMediaAccess']) {
        await assert.rejects(f.call(who, 'pilot:' + action, { projectId, recordId: record._id, mediaId: record.media[0].id }),
          { code: 'NO_ACCESS' }, who + ' ' + action);
      }
      assert.equal(f.storage.tempCalls.length, links);
    }
  });

  async function publishWithLostReceipt(f) {
    const page = await f.recordPage(await f.schedulePage(worker));
    await fillAndCapture(page, 'video', 1);
    f.dropPublishOnce();
    await page.submit();
    assert.equal(page.data.draftLocked, true);
    page.onUnload();
    return JSON.parse(f.drafts.get(DRAFT_KEY));
  }

  for (const close of ['停写', '恰到截止']) test('开工日返修：已写丢回执后' + close + '从排工卡只读核对', async t => {
    const f = await pilotOpening(t);
    const original = await publishWithLostReceipt(f);
    if (close === '停写') f.siteRecord.writeEnabled = false;
    else f.setTime(f.siteRecord.endsAtMs);
    const plan = await f.schedulePage(worker);
    assert.deepEqual([plan.data.recordEntry, plan.data.recordReview, plan.data.pilotRecords.length], [false, true, 1]);
    const planWxml = fs.readFileSync(path.join(candidateRoot, 'pages/schedule/schedule.wxml'), 'utf8');
    assert.match(planWxml, /wx:if="{{recordReview}}"[^>]*data-review="1"[^>]*bindtap="openPilotRecord"/);
    const recordWxml = fs.readFileSync(path.join(candidateRoot, 'pages/record/record.wxml'), 'utf8');
    assert.match(recordWxml, /reviewOnly \? '核对发布回执'/);
    const page = await f.recordPage(plan, true);
    assert.deepEqual([page.data.reviewOnly, page.data.requestId, page.data.location, page.data.note],
      [true, original.requestId, original.publishPayload.location, original.publishPayload.note]);
    const beforeDb = structuredClone(f.db.data);
    const before = { calls: f.calls.length, uploads: f.storage.uploadCalls.length, versions: f.storage.versionCounter };
    await page.submit();
    const end = JSON.parse(f.drafts.get(DRAFT_KEY));
    const reads = f.calls.slice(before.calls);
    assert.deepEqual(reads.map(call => call.data.action), ['pilot:getSiteRecordReceipt']);
    const { action, projectId: pid, expectedActorUserId, ...frozen } = reads[0].data;
    assert.deepEqual([pid, expectedActorUserId, frozen], [projectId, wxUser(worker), original.publishPayload]);
    assert.equal(page.completed, true, page.data.submitError);
    assert.deepEqual([end.requestId, end.state], [original.requestId, 'published']);
    assert.deepEqual(f.db.data, beforeDb);
    assert.deepEqual([f.storage.uploadCalls.length, f.storage.versionCounter], [before.uploads, before.versions]);
    const counts = [Object.keys(f.db.data.site_records).length, Object.keys(f.db.data.site_record_receipts).length,
      Object.values(f.db.data.audit_events).filter(row => row.action === 'publishSiteRecord').length];
    assert.deepEqual(counts, [1, 1, 1]);
    assert.equal((await f.schedulePage(worker)).data.recordReview, false);
    t.diagnostic(JSON.stringify({ evidence: close, navigation: 1, receiptReads: reads.length, requestId: original.requestId,
      recordId: plan.data.pilotRecords[0].id, counts, uploadsAdded: 0, solidificationsAdded: 0, businessWritesAdded: 0,
      localState: end.state }));
  });

  test('开工日返修：回执缺失或不可信、换账号及退册均保留原笔', async t => {
    const f = await pilotOpening(t);
    const original = await publishWithLostReceipt(f);
    const raw = f.drafts.get(DRAFT_KEY);
    f.siteRecord.writeEnabled = false;
    const plan = await f.schedulePage(worker);
    const page = await f.recordPage(plan, true);
    const before = f.calls.length;
    const [key, receipt] = Object.entries(f.db.data.site_record_receipts)[0];
    const beforeDb = structuredClone(f.db.data);
    delete f.db.data.site_record_receipts[key];
    await page.submit();
    assert.equal(f.drafts.get(DRAFT_KEY), raw);
    f.db.data.site_record_receipts[key] = receipt;

    const transport = wx.cloud.callFunction;
    wx.cloud.callFunction = async request => {
      const reply = await transport(request);
      assert.equal(reply.result.ok, true);
      return { result: { ...reply.result, requestId: 'synthetic-mismatched-receipt' } };
    };
    await page.submit();
    wx.cloud.callFunction = transport;
    assert.equal(f.drafts.get(DRAFT_KEY), raw);
    await assert.rejects(f.call(worker, 'pilot:getSiteRecordReceipt', { ...original.publishPayload,
      projectId, expectedActorUserId: wxUser(worker), note: 'synthetic changed content' }),
    { code: 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD' });
    const otherPlan = await f.schedulePage(manager);
    assert.equal(otherPlan.data.recordReview, false);
    const route = new URL('/pages/record/record?mode=site&review=1&projectId=' + projectId +
      '&scheduleId=' + original.scheduleId, 'https://synthetic.local');
    assert.equal((await f.loadRecord(route)).data.project, null);
    await page.submit();
    assert.equal(f.drafts.get(DRAFT_KEY), raw);
    const member = Object.values(f.db.data.project_members).find(row => row.projectId === projectId && row.userId === wxUser(worker));
    member.status = 'left';
    f.setOpenid(worker);
    assert.equal((await f.loadRecord(route)).data.project, null);
    await page.submit();
    assert.equal(f.drafts.get(DRAFT_KEY), raw);
    member.status = 'active';
    const writes = f.calls.slice(before).filter(call => /prepareSiteMediaUpload|confirmSiteMediaUpload|publishSiteRecord/.test(call.data.action));
    assert.equal(writes.length, 0);
    assert.deepEqual(f.db.data, beforeDb);
    assert.equal(f.storage.uploadCalls.length, 1);
    t.diagnostic(JSON.stringify({ evidence: '保留原笔', missing: true, malformed: true, changedPayloadRejected: true,
      switchedAccount: true, membershipRevoked: true, originalDraftUnchanged: true, writeCallsAdded: writes.length }));
  });

  test('开工日返修：声明专项后无效配置禁止准入写入，原准入和合法专项只读可用', async t => {
    const f = await pilotOpening(t);
    const outsider = 'openid-synthetic-config-outsider';
    const ctx = who => ({ APPID, OPENID: who, ENV: TARGET_ENV });
    const snapshot = () => structuredClone(f.db.data);
    const valid = { ...f.siteRecord, writeEnabled: false };
    const variants = [null, {}, { ...valid, enabled: false }, { ...valid, date: '12/08' },
      { ...valid, date: '2026-02-30' }, { ...valid, endsAtMs: undefined }, { ...valid, writeEnabled: undefined }];
    for (const siteRecord of variants) {
      const prior = snapshot();
      const service = createService(f.db, { envId: TARGET_ENV, siteMediaConfig: { ...f.mediaConfig,
        pilotAdmission: { ...f.mediaConfig.pilotAdmission, siteRecord } } });
      const run = (who, action, body) => service.execute({ action, ...body }, ctx(who));
      await assert.rejects(run(outsider, 'pilot:identify'), { code: 'IDENTITY_UNAVAILABLE' });
      await assert.rejects(run(outsider, 'identify'), { code: 'NO_ACCESS' });
      for (const action of ['requestBindingNumber', 'createInvitation', 'approveInvitation', 'getFirstSchedule', 'listSiteRecords']) {
        await assert.rejects(run(manager, 'pilot:' + action, { projectId, expectedActor: wxUser(manager) }), { code: 'ENTRY_DISABLED' });
      }
      assert.ok((await run(manager, 'pilot:listMyProjects')).projects.some(row => row.id === projectId));
      assert.deepEqual(snapshot(), prior);
    }
    const memberCall = (who, action, body = {}) => f.membershipService.execute({ action: 'pilot:' + action,
      expectedActor: wxUser(who), ...body }, ctx(who));
    const ordinary = await memberCall(outsider, 'identify');
    assert.equal(ordinary.actorUserId, wxUser(outsider));
    assert.equal((await memberCall(manager, 'getMembers', { projectId })).members.length, 3);
    f.siteRecord.writeEnabled = false;
    // 内存 SDK 首次查询会创建空容器，预建以便比较数据库行。
    f.db.data.site_records = {};
    const prior = snapshot();
    const plan = await f.schedulePage(worker);
    assert.deepEqual([plan.data.recordReadable, plan.data.recordEntry, plan.data.recordListState], [true, false, 'loaded']);
    assert.deepEqual(snapshot(), prior);
    t.diagnostic(JSON.stringify({ evidence: '专项配置', invalidVariants: variants.length,
      accountsAdded: 0, membersAdded: 0, auditsAdded: 0, ordinaryAdmission: true, validReadOnly: true }));
  });

  test('开工日返修：施工记录列表区分读取中、失败及成功空列表并隔离账号和项目', async t => {
    const f = await pilotOpening(t);
    const empty = await f.schedulePage(manager);
    const wxml = fs.readFileSync(path.join(candidateRoot, 'pages/schedule/schedule.wxml'), 'utf8');
    assert.match(wxml, /wx:if="{{recordListState === 'loading'}}"[^>]*>正在读取施工记录/);
    assert.match(wxml, /wx:elif="{{recordListState === 'error'}}"[^>]*>{{recordListError}}/);
    assert.match(wxml, /wx:elif="{{recordListState === 'loaded' && !pilotRecords.length}}"[^>]*>暂无施工记录/);
    const emptyShown = page => page.data.recordReadable && page.data.recordListState === 'loaded' && !page.data.pilotRecords.length;
    assert.equal(emptyShown(empty), true);
    await publishWithLostReceipt(f);
    const plan = await f.schedulePage(manager);
    const [saved] = plan.data.pilotRecords;
    assert.ok(saved);
    const transport = wx.cloud.callFunction;
    let signalRequest;
    let rejectList;
    const requested = new Promise(resolve => { signalRequest = resolve; });
    wx.cloud.callFunction = args => args.data.action === 'pilot:listSiteRecords'
      ? new Promise((resolve, reject) => { rejectList = reject; signalRequest(); }) : transport(args);
    const reload = plan.initPilot();
    await requested;
    const waiting = [plan.data.recordListState, emptyShown(plan), plan.data.pilotRecords.length];
    assert.deepEqual(waiting, ['loading', false, 0]);
    rejectList(new Error('synthetic list timeout'));
    await reload;
    const failed = [plan.data.recordListState, emptyShown(plan), plan.data.pilotRecords.length];
    assert.deepEqual(failed, ['error', false, 0]);
    assert.match(plan.data.recordListError, /重新读取/);
    wx.cloud.callFunction = transport;
    await plan.initPilot();
    assert.deepEqual([plan.data.recordListState, plan.data.pilotRecords.length, plan.data.pilotRecords[0].id],
      ['loaded', 1, saved.id]);

    const switched = [];
    const mediaEvent = { currentTarget: { dataset: { recordId: saved.id, mediaId: saved.media[0].id } } };
    for (const [who, expectedCode] of [[owner, 'PILOT_ACCOUNT_CHANGED'], ['synthetic-unregistered-review', 'IDENTITY_UNAVAILABLE']]) {
      for (const phase of ['listSiteRecords', 'getTodayTradeReport']) {
        await plan.openPilotRecordMedia(mediaEvent);
        assert.ok(plan.data.playingRecordMedia);
        let code;
        wx.cloud.callFunction = async args => {
          if (args.data.action !== 'pilot:' + phase) return transport(args);
          f.setOpenid(who);
          const reply = await transport(args);
          code = reply.result.code;
          return reply;
        };
        await plan.initPilot();
        wx.cloud.callFunction = transport;
        assert.equal(code, expectedCode);
        const { project, pilotSchedule, recordReadable, recordEntry, recordReview, canManage, pilotReport,
          playingRecordMedia, recordListState, pilotRecords, error, loading, saving, pendingRequest } = plan.data;
        assert.deepEqual([project, pilotSchedule, recordReadable, recordEntry, recordReview, canManage, pilotReport,
          playingRecordMedia, recordListState, pilotRecords.length, loading, saving, pendingRequest, plan.trusted],
        [null, null, false, false, false, false, null, null, 'error', 0, false, false, null, null]);
        assert.match(error, /账号.*重新读取/);
        const callsBefore = f.calls.length;
        const uiBefore = f.ui.length;
        plan.openPilotRecord();
        await plan.openPilotRecordMedia(mediaEvent);
        const oldEntrancesAddedCalls = f.calls.length - callsBefore;
        assert.deepEqual([oldEntrancesAddedCalls, f.ui.length - uiBefore], [0, 0]);
        f.setOpenid(manager);
        await plan.initPilot();
        assert.deepEqual([plan.data.project.id, plan.data.pilotSchedule.id, plan.data.pilotRecords.length,
          plan.data.pilotRecords[0].id, plan.data.pilotReport.doneCount], [projectId, f.planned.scheduleId, 1, saved.id, 1]);
        switched.push({ phase, code, projectShown: !!project, scheduleShown: !!pilotSchedule, recordsShown: pilotRecords.length,
          reportShown: !!pilotReport, playerShown: !!playingRecordMedia, oldEntrancesAddedCalls,
          restoredRecordId: plan.data.pilotRecords[0].id, restoredDoneCount: plan.data.pilotReport.doneCount });
      }
    }
    f.setOpenid(manager);
    const other = f.openingPage('schedule/schedule.js');
    other.onLoad({ mode: 'pilot', projectId: 'p_' + 'b'.repeat(32) });
    await other.onShow();
    assert.deepEqual([other.data.project, other.data.recordReadable, other.data.pilotRecords.length], [null, false, 0]);
    t.diagnostic(JSON.stringify({ evidence: '管家列表', waiting, failed, successfulEmpty: true, recovered: 1,
      recoveredRecordId: saved.id, switched,
      otherProjectRecords: other.data.pilotRecords.length }));
  });

  test('开工日影像返修：身份失效清除视图，忽略迟到回包，超时可重试并恢复原账号', async t => {
    const f = await pilotOpening(t);
    await publishWithLostReceipt(f);
    const plan = await f.schedulePage(manager);
    const [saved] = plan.data.pilotRecords;
    const mediaEvent = { currentTarget: { dataset: { recordId: saved.id, mediaId: saved.media[0].id } } };
    const wxml = fs.readFileSync(path.join(candidateRoot, 'pages/schedule/schedule.wxml'), 'utf8');
    assert.match(wxml, /wx:if="{{recordMediaError}}"[^>]*>{{recordMediaError}}/);
    assert.match(wxml, /<video wx:if="{{playingRecordMedia}}" src="{{playingRecordMedia}}"/);
    await plan.openPilotRecordMedia(mediaEvent);
    const originalVideo = plan.data.playingRecordMedia;
    assert.ok(originalVideo);
    const transport = wx.cloud.callFunction;
    wx.cloud.callFunction = async () => { throw Object.assign(new Error('synthetic media timeout'), { code: 'TIMEOUT' }); };
    await plan.openPilotRecordMedia(mediaEvent);
    assert.match(plan.data.recordMediaError, /再次点击查看/);
    assert.deepEqual([plan.data.project.id, plan.data.pilotRecords[0].id, plan.data.playingRecordMedia],
      [projectId, saved.id, originalVideo]);
    wx.cloud.callFunction = transport;
    const beforeRetry = f.storage.tempCalls.length;
    await plan.openPilotRecordMedia(mediaEvent);
    assert.equal(plan.data.recordMediaError, '');
    const retryReads = f.storage.tempCalls.length - beforeRetry;
    assert.equal(retryReads, 1);

    let markAuthorized;
    let releaseReply;
    const authorized = new Promise(resolve => { markAuthorized = resolve; });
    const deliverLate = new Promise(resolve => { releaseReply = resolve; });
    wx.cloud.callFunction = async args => {
      const reply = await transport(args);
      markAuthorized(reply.result.ok);
      await deliverLate;
      return reply;
    };
    const late = plan.openPilotRecordMedia(mediaEvent);
    assert.equal(await authorized, true);
    let code;
    wx.cloud.callFunction = async args => {
      const reply = await transport(args);
      code = reply.result.code;
      return reply;
    };
    f.setOpenid('synthetic-unregistered-review');
    const tempBeforeDenial = f.storage.tempCalls.length;
    await plan.openPilotRecordMedia(mediaEvent);
    assert.equal(code, 'IDENTITY_UNAVAILABLE');
    const denialLinksAdded = f.storage.tempCalls.length - tempBeforeDenial;
    assert.equal(denialLinksAdded, 0);
    const view = () => {
      const { project, pilotSchedule, pilotRecords, pilotReport, playingRecordMedia, recordReadable,
        recordEntry, recordReview, canManage } = plan.data;
      return [!!project, !!pilotSchedule, pilotRecords.length, !!pilotReport, !!playingRecordMedia,
        recordReadable, recordEntry, recordReview, canManage];
    };
    const cleared = [false, false, 0, false, false, false, false, false, false];
    assert.deepEqual(view(), cleared);
    assert.equal(plan.trusted, null);
    assert.match(plan.data.error, /账号.*重新读取/);
    const beforeBlocked = f.calls.length;
    await plan.openPilotRecordMedia(mediaEvent);
    assert.equal(f.calls.length, beforeBlocked);
    const uiBeforeLate = f.ui.length;
    releaseReply();
    await late;
    const lateView = view();
    const lateUiActions = f.ui.length - uiBeforeLate;
    assert.deepEqual(lateView, cleared);
    assert.equal(lateUiActions, 0);

    wx.cloud.callFunction = transport;
    f.setOpenid(manager);
    await plan.initPilot();
    assert.deepEqual([plan.data.project.id, plan.data.pilotSchedule.id, plan.data.pilotRecords.length,
      plan.data.pilotRecords[0].id, plan.data.pilotReport.doneCount, plan.data.playingRecordMedia],
    [projectId, f.planned.scheduleId, 1, saved.id, 1, null]);
    await plan.openPilotRecordMedia(mediaEvent);
    assert.ok(plan.data.playingRecordMedia);
    t.diagnostic(JSON.stringify({ evidence: '影像身份失效', code, retryReads, denialLinksAdded,
      lateView, lateUiActions, blockedCallsAdded: 0, restoredRecordId: saved.id,
      restoredDoneCount: plan.data.pilotReport.doneCount, restoredPlayback: !!plan.data.playingRecordMedia }));
  });

  test('试点开工日制品：排期外、休息日、非成员和其他业务无记录写入', async t => {
    const f = await pilotOpening(t, ['2026-12-08']);
    const body = { projectId, scheduleId: f.planned.scheduleId, scheduleVersion: 1, requestId: 'synthetic-opening-blocked',
      declared: { mediaType: 'image', contentType: 'image/jpeg', bytes: 2048, durationSeconds: 0, capturedAt: '2026-12-08 09:00:00' } };
    assert.equal((await f.schedulePage(worker)).data.recordEntry, false);
    await assert.rejects(f.call(worker, 'pilot:prepareSiteMediaUpload', body), { code: 'SCHEDULE_NOT_ACTIVE_TODAY' });
    f.setTime(Date.parse('2026-12-07T02:00:00Z'));
    assert.equal((await f.schedulePage(worker)).data.recordEntry, false);
    await assert.rejects(f.call(worker, 'pilot:prepareSiteMediaUpload', body), { code: 'SCHEDULE_NOT_ACTIVE_TODAY' });
    await f.membershipService.execute({ action: 'identify' }, { APPID, OPENID: 'openid-pilot-outsider', ENV: TARGET_ENV });
    await assert.rejects(f.call('openid-pilot-outsider', 'pilot:getSiteRecordContext', { projectId }), { code: 'NO_ACCESS' });
    await assert.rejects(f.call(worker, 'pilot:getSiteRecordContext', { projectId: 'p_' + 'b'.repeat(32) }), { code: 'NO_ACCESS' });
    await assert.rejects(f.call(worker, 'pilot:createInvitation', { projectId }), { code: 'ENTRY_DISABLED' });
    await assert.rejects(f.call(worker, 'pilot:saveDemolitionAcceptance', { projectId }), { code: 'ENTRY_DISABLED' });
    await assert.rejects(f.call(worker, 'getSiteRecordContext', { projectId }), { code: 'NO_ACCESS' });
    assert.deepEqual([f.storage.uploadCalls.length, Object.keys(f.db.data.site_records || {}).length,
      Object.keys(f.db.data.site_record_receipts || {}).length, Object.keys(f.db.data.media_assets || {}).length], [0, 0, 0, 0]);
  });
}

for (const variant of [{ type: 'image', count: 3, label: '3张照片' }, { type: 'video', count: 1, label: '1段视频' }]) {
  test(`正向：真实Page→客户端→服务→内存DB/存储替身，${variant.label} 全链发布并冻结安排快照`, async () => {
    const env = setup();
    const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, variant.type, variant.count);
    const before = env.calls.length;
    await page.submit();
    await wait(80);
    const actions = env.calls.slice(before).map(row => row.data.action);
    assert.equal(actions.filter(a => a === 'prepareSiteMediaUpload').length, variant.count);
    assert.equal(actions.filter(a => a === 'confirmSiteMediaUpload').length, variant.count);
    assert.equal(actions.filter(a => a === 'publishSiteRecord').length, 1);
    assert.equal(env.storage.uploadCalls.length, variant.count);
    assert.equal(page.completed, true);
    assert.equal(env.ui.some(item => item.type === 'navigateBack'), true);
    const records = Object.values(env.db.data.site_records || {});
    assert.equal(records.length, 1);
    const record = records[0];
    assert.equal(record.kind, 'worker');
    assert.equal(record.date, TODAY);
    assert.equal(record.location, '厨房、客卫');
    assert.equal(record.scheduleSnapshot.version, 1);
    assert.equal(record.scheduleSnapshot.content, '水电开槽与布管（v1）');
    assert.equal(record.scheduleSnapshot.scheduleId, ids.scheduleId);
    assert.equal(record.media.length, variant.count);
    assert.equal(record.publishedAt, NOW.toISOString(), '发布时间来自服务端');
    assert.ok(record.media.every(item => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(item.capturedAt)),
      '拍摄时间来自设备并单独标记');
    assert.ok(record.media.every(item => item.capturedAt !== record.publishedAt),
      '设备拍摄时间与服务端发布时间分别标记，不混用');
    assert.equal(Object.values(env.db.data.site_record_receipts || {}).length, 1);
    assert.equal(Object.values(env.db.data.media_assets || {}).filter(item => item.status === 'confirmed' && item.recordId).length, variant.count);
    assert.equal(Object.values(env.db.data.audit_events || {}).some(item => item.action === 'publishSiteRecord'), true);
    // 成功草稿保留事实，不清除
    assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published');
  });
}

test('媒体处理边界：压缩调用、展示层水印、照片≤9、视频≤60、非相机来源拒绝', async () => {
  const front = require('../miniprogram/utils/site-media');
  assert.equal(front.mediaError([]).includes('请先拍摄'), true);
  const image = (id, extra = {}) => ({ id, mediaType: 'image', source: 'camera', path: `wxfile://${id}`,
    capturedAt: `${TODAY} 09:30:00`, declared: { mediaType: 'image', contentType: 'image/jpeg',
      bytes: 2048, durationSeconds: 0, capturedAt: `${TODAY} 09:30:00` }, ...extra });
  const ten = Array.from({ length: 10 }, (_, i) => image(`m${i}`));
  assert.match(front.mediaError(ten), /最多 9 张/);
  assert.match(front.mediaError([image('a'), image('b')]), /至少.*3 张/);
  assert.match(front.mediaError([image('a', { source: 'simulated' }), image('b'), image('c')]), /只允许设备相机/);
  const video = { id: 'v1', mediaType: 'video', source: 'camera', path: 'wxfile://v1',
    capturedAt: `${TODAY} 09:30:00`, declared: { mediaType: 'video', contentType: 'video/mp4',
      bytes: 4096, durationSeconds: 61, capturedAt: `${TODAY} 09:30:00` } };
  assert.match(front.mediaError([video]), /不完整|不符合/);
  assert.equal(front.mediaError([{ ...video, declared: { ...video.declared, durationSeconds: 60 } }]), '');
  // 页面确实调用了官方压缩接口，并只生成展示层文字（不是烧入像素）
  const env = setup();
  const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await page.capture({ currentTarget: { dataset: { type: 'image' } } });
  await wait(5);
  const first = page.data.media[0];
  assert.equal(first.compressionApplied, true);
  assert.equal(first.watermarkApplied, true, '照片时间水印必须烧入并导出新文件');
  assert.equal(first.sizeVerified, true);
  assert.match(first.watermarkText, /拍摄时间/);
  assert.ok(first.path.endsWith('.watermarked.jpg'), '上传路径必须是 Canvas 导出文件');
  assert.equal(first.declared.bytes, EXPORT_IMAGE_BYTES, '声明大小必须取自导出文件');
  assert.notEqual(first.path, first.originalPath, '不得上传未经处理的原素材');
  const source = fs.readFileSync(path.join(__dirname, '../miniprogram/utils/site-media.js'), 'utf8');
  assert.ok(source.includes('canvasToTempFilePath') && source.includes('fillText') &&
    source.includes('createOffscreenCanvas'), '必须用原生 Canvas 绘制并导出带水印的照片文件');
});

// ==================== 权限、文件归属、上传门槛 ====================

function declaredFor(type, overrides = {}) {
  return { mediaType: type, contentType: type === 'video' ? 'video/mp4' : 'image/jpeg',
    bytes: 2048, durationSeconds: type === 'video' ? 15 : 0,
    capturedAt: `${TODAY} 09:30:00`, ...overrides };
}

async function directUpload(env, ids, who, requestId, options = {}) {
  const { type = 'image', count = 3, declaredOverride = null, uploadDeclaredOverride = null,
    skipConfirm = false, foreignFileID = null, foreignEnvFileID = null,
    scheduleVersion = 1, scheduleId = ids.scheduleId, trade = '水电',
    noScheduleBinding = false, owner = null } = options;
  const binding = noScheduleBinding ? {} : { scheduleId, scheduleVersion, trade };
  env.setOpenid(who);
  const assets = [];
  for (let i = 0; i < count; i++) {
    const declared = declaredFor(type, declaredOverride || {});
    const prepared = await env.call(who, 'prepareSiteMediaUpload',
      { projectId: ids.projectId, requestId, declared, ...binding });
    const stored = await env.storage.upload({ cloudPath: prepared.cloudPath,
      filePath: `synthetic-${requestId}-${i}`, openid: who,
      declared: uploadDeclaredOverride ? { ...declared, ...uploadDeclaredOverride } : declared });
    if (!skipConfirm) {
      await env.call(who, 'confirmSiteMediaUpload', { projectId: ids.projectId, requestId,
        uploadId: prepared.uploadId, fileID: foreignFileID || foreignEnvFileID || stored.fileID,
        ...binding });
    }
    assets.push({ uploadId: prepared.uploadId, cloudPath: prepared.cloudPath,
      fileID: stored.fileID, declared });
  }
  return assets;
}

async function directPublish(env, ids, who, requestId, assets, overrides = {}) {
  return env.call(who, 'publishSiteRecord', {
    projectId: ids.projectId, requestId, scheduleId: ids.scheduleId, scheduleVersion: 1,
    trade: '水电', location: '厨房', note: '虚构测试：现场说明',
    media: assets.map(item => ({ uploadId: item.uploadId, fileID: item.fileID, declared: item.declared })),
    ...overrides
  });
}

function memberRow(env, userId) {
  return Object.keys(env.db.data.project_members || {})
    .find(key => env.db.data.project_members[key].userId === userId);
}

test('权限：同项目可见、跨项目/移出后拒绝、非对应工种拒绝、私有影像逐次授权', async () => {
  const env = setup();
  const ids = await seed(env);
  installSiteProof([ids.projectId]);
  const assets = await directUpload(env, ids, 'openid-worker', 'req-permission');
  const published = await directPublish(env, ids, 'openid-worker', 'req-permission', assets);
  const mediaId = Object.values(env.db.data.site_records)[0].media[0].id;

  // 同项目管家立即可见；列表不暴露完整身份编号或私有 fileID。
  env.setOpenid('openid-manager');
  const visible = await env.call('openid-manager', 'listSiteRecords', { projectId: ids.projectId });
  assert.equal(visible.records.length, 1);
  assert.equal(visible.records[0].id, published.recordId);
  assert.ok(!JSON.stringify(visible).includes(ids.workerUserId), '列表不得出现完整内部编号');
  assert.ok(!JSON.stringify(visible).includes('cloud://'), '列表不得暴露私有文件 ID');
  assert.match(visible.records[0].authorLabel, /成员 /);

  // 非成员与跨项目读取均被拒绝。
  await assert.rejects(env.call('openid-stranger', 'listSiteRecords', { projectId: ids.projectId }),
    error => error && error.code === 'NO_ACCESS');
  await assert.rejects(env.call('openid-stranger', 'getSiteRecordMediaAccess',
    { projectId: ids.projectId, recordId: published.recordId, mediaId }),
  error => error && error.code === 'NO_ACCESS');
  await assert.rejects(env.call('openid-worker', 'listSiteRecords', { projectId: 'p_other_synthetic' }),
    error => error && error.code === 'NO_ACCESS');

  // 私有影像每次访问都重新校验成员，返回短期链接与边界说明。
  // 期限三分列：请求期限 / 平台返回值 / 实际过期验证；缺平台证明不写保证到期时间。
  const access = await env.call('openid-manager', 'getSiteRecordMediaAccess',
    { projectId: ids.projectId, recordId: published.recordId, mediaId });
  assert.equal(access.requestedMaxAgeSeconds, backendMedia.MEDIA_RULES.TEMP_URL_MAX_AGE_SECONDS);
  assert.equal(access.platformMaxAgeSeconds, null, '真实SDK只返回请求参数，平台期限未知');
  assert.equal(access.maxAgeSeconds, backendMedia.MEDIA_RULES.TEMP_URL_MAX_AGE_SECONDS);
  assert.equal(access.requestedMaxAgeSeconds, backendMedia.MEDIA_RULES.TEMP_URL_MAX_AGE_SECONDS);
  assert.equal(access.expiresAtVerified, false);
  assert.ok(access.url.startsWith('https://synthetic-private.local/'));
  assert.equal(access.expiresAtVerified, false, '未取得平台实际过期证明，不得声称已验证');
  assert.equal(access.expiresAt, null, '不伪造具体到期时间');
  assert.match(access.expiryEvidence, /实际到期时间/);
  assert.ok(access.boundary.includes('已下载副本'));
  assert.ok(!JSON.stringify(access).includes('cloud://'), '不返回私有文件 ID 给客户端');

  // 成员移出后：读取记录与换取链接都立即拒绝。
  env.db.data.project_members[memberRow(env, ids.managerUserId)].status = 'left';
  await assert.rejects(env.call('openid-manager', 'listSiteRecords', { projectId: ids.projectId }),
    error => error && error.code === 'NO_ACCESS');
  await assert.rejects(env.call('openid-manager', 'getSiteRecordMediaAccess',
    { projectId: ids.projectId, recordId: published.recordId, mediaId }),
  error => error && error.code === 'NO_ACCESS');
  assert.equal(env.storage.tempCalls.length, 1, '移出后不得再签发链接');

  // 先在合法工种下确认上传意图，再把工种改掉：发布与新的上传意图都必须被拒绝。
  const otherAssets = await directUpload(env, ids, 'openid-worker', 'req-wrong-trade');
  const workerRow = memberRow(env, ids.workerUserId);
  env.db.data.project_members[workerRow].trades = ['泥瓦'];
  await assert.rejects(directPublish(env, ids, 'openid-worker', 'req-wrong-trade', otherAssets),
    error => error && error.code === 'WORKER_TRADE_MISMATCH');
  await assert.rejects(directUpload(env, ids, 'openid-worker', 'req-wrong-trade-intent'),
    error => error && error.code === 'WORKER_TRADE_MISMATCH');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
});

test('上传门槛与归属：未完成确认、伪造完成标志、异属文件、路径/大小不符、视频61秒均拒绝', async () => {
  // 1) 未确认 + 伪造 saved/source 标志
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const assets = await directUpload(env, ids, 'openid-worker', 'req-unconfirmed', { skipConfirm: true });
    const forged = assets.map(item => ({ ...item, saved: true, source: 'camera' }));
    await assert.rejects(directPublish(env, ids, 'openid-worker', 'req-unconfirmed', forged),
      error => error && error.code === 'MEDIA_NOT_CONFIRMED');
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  }
  // 2) R1 新契约：链接不提供物理创建者，业务归属由数据库意图 + 当前访问权/写准入保证；
  //    别人的 uploadId 由另一微信账号确认时仍必须拒绝。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    env.storage.forceOwnerOpenid = 'openid-other';
    const assets = await directUpload(env, ids, 'openid-worker', 'req-foreign', { skipConfirm: true });
    await assert.rejects(env.call('openid-manager', 'confirmSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-foreign', uploadId: assets[0].uploadId,
      fileID: assets[0].fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' }),
    error => error && error.code === 'MEDIA_INTENT_OWNER_MISMATCH');
  }
  // 3) fileID 路径与签发的一次性路径不一致
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    await assert.rejects(directUpload(env, ids, 'openid-worker', 'req-path',
      { foreignFileID: `cloud://${TARGET_ENV}.${SYNTHETIC_BUCKET}/site-records/other/other.jpg` }),
    error => error && error.code === 'MEDIA_FILE_MISMATCH');
  }
  // 4) 声明大小与云端对象不符
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    await assert.rejects(directUpload(env, ids, 'openid-worker', 'req-bytes',
      { uploadDeclaredOverride: { bytes: 9999 } }),
    error => error && error.code === 'MEDIA_FACT_MISMATCH');
  }
  // 5) 视频 61 秒 / 照片超过 9 张 / 不足 3 张且无视频
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    await assert.rejects(env.call('openid-worker', 'prepareSiteMediaUpload',
      { projectId: ids.projectId, requestId: 'req-long-video', declared: declaredFor('video', { durationSeconds: 61 }) }),
    error => error && error.code === 'BAD_INPUT');
    assert.equal(backendMedia.mediaListError(Array.from({ length: 10 }, () => declaredFor('image'))).includes('最多'), true);
    assert.equal(backendMedia.mediaListError([declaredFor('image'), declaredFor('image')]).includes('至少'), true);
  }
});

test('部分上传结果未知：已确认件复用、未知件不重传、保持未决（R6-a 迁移）', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  env.storage.failUploadAt = 1;
  await page.submit(); await wait(80);
  assert.equal(page.completed, false);
  assert.match(page.data.submitError, /上传结果未知|不要重传或换号/);
  const failedDraft = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(failedDraft.uploads.length, 2, '已确认文件与上传未知的原意图都保留');
  assert.equal(failedDraft.uploads[0].status, 'confirmed', '第一个成功文件已落盘保留');
  assert.equal(failedDraft.uploads[1].status, 'upload_unknown', 'R6-a：已发送但结果未知');
  assert.equal(failedDraft.uploads[1].fileID, '');
  assert.ok(failedDraft.uploads[1].uploadId && failedDraft.uploads[1].cloudPath);
  assert.equal(failedDraft.state, 'failed', '上传失败不是「发布结果未知」');
  assert.equal(env.storage.uploadCalls.length, 2);
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  // 固化查无结果不证明临时上传未完成：只核对原意图，不重传、不换号、不换路径。
  const prepares = env.calls.filter(row => row.data.action === 'prepareSiteMediaUpload').length;
  await page.submit(); await wait(100);
  assert.equal(page.completed, false, '未知阶段保持未决');
  assert.equal(env.storage.uploadCalls.length, 2, '未知上传不得重复写同路径');
  assert.equal(env.calls.filter(row => row.data.action === 'prepareSiteMediaUpload').length,
    prepares, '不重新签发第二路径');
  assert.equal(env.calls.filter(row => row.data.action === 'publishSiteRecord').length, 0);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).uploads[1].status, 'upload_unknown');
  // 明确「发送前」失败：prepared 阶段尚未发送，修复后仍可按原路径发送一次。
  {
    const env2 = setup(); const ids2 = await seed(env2);
    const page2 = await readyRecordPage(env2, ids2);
    await fillAndCapture(page2, 'video', 1);
    const originalSet = global.wx.setStorageSync;
    let writes = 0;
    global.wx.setStorageSync = (key, value) => {
      writes += 1;
      if (writes === 2) throw new Error('synthetic draft write failure');
      return originalSet(key, value);
    };
    await page2.submit(); await wait(60);
    global.wx.setStorageSync = originalSet;
    const draft2 = JSON.parse(env2.drafts.get(DRAFT_KEY));
    assert.equal(draft2.uploads.length, 0, '写盘失败时 prepared 意图未能落盘');
    assert.equal(env2.storage.uploadCalls.length, 0, '发送前写盘失败零上传');
    await page2.submit(); await wait(140);
    assert.equal(page2.completed, true, '明确发送前失败修复后可完成');
    assert.equal(env2.storage.uploadCalls.length, 1, '只发送一次，不重复写');
    assert.equal(Object.values(env2.db.data.site_records).length, 1);
  }
});

test('未知结果同号恢复：响应丢失后服务端结果唯一，不换号不重复生效', async () => {
  const env = setup();
  const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  env.dropPublishOnce();
  await page.submit();
  await wait(80);
  assert.equal(page.data.unknownResult, true);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'unknown');
  assert.equal(Object.values(env.db.data.site_records).length, 1, '服务端已提交，结果未知不等于未提交');
  const requestId = JSON.parse(env.drafts.get(DRAFT_KEY)).requestId;

  await page.submit();
  await wait(100);
  assert.equal(page.completed, true);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).requestId, requestId, '必须使用同编号');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  assert.equal(Object.values(env.db.data.site_record_receipts).length, 1);
  assert.equal(Object.values(env.db.data.media_assets).filter(item => item.recordId).length, 3);
  assert.match(page.data.draftNotice, /同编号结果已核对/);
});

// ==================== 会话/迟到响应、历史、维护、草稿与页面读取 ====================

test('会话切换与迟到响应：离页/改身份/切世代只保留原记录事实，不更新错误页面或导航', async () => {
  for (const variant of ['unload', 'identity', 'epoch']) {
    const env = setup();
    const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'image', 3);
    env.holdAction('publishSiteRecord');
    const running = page.submit();
    for (let i = 0; i < 25 && !env.held(); i++) await wait(20);
    assert.equal(env.held(), true, variant + ' 发布响应应挂起');
    const uiBefore = env.ui.length;
    let updates = 0;
    const original = page.setData.bind(page);
    page.setData = values => { updates++; original(values); };
    if (variant === 'unload') page.onUnload();
    else if (variant === 'identity') page.trusted = { userId: 'u_other_synthetic_identity', envId: TARGET_ENV };
    else page.epoch += 1;
    env.release();
    await running;
    await wait(30);
    assert.equal(updates, 0, variant + ' 迟到回调不得写页面');
    assert.equal(env.ui.length, uiBefore, variant + ' 不得提示成功或导航');
    assert.equal(Object.values(env.db.data.site_records).length, 1, '原记录事实保留');
    assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published', '草稿事实留痕');
  }
  // 确认期间/提交前已失效：零云调用。
  {
    const env = setup();
    const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'image', 3);
    const before = env.calls.length;
    page.onUnload();
    await page.submit();
    await wait(30);
    assert.equal(env.calls.length, before, '失效页面零发送');
  }
});

test('历史不覆盖：安排调整不改写已发布快照；同号不同内容拒绝；无更新/删除入口', async () => {
  const env = setup();
  const ids = await seed(env);
  installSiteProof([ids.projectId]);
  const assets = await directUpload(env, ids, 'openid-worker', 'req-history');
  await directPublish(env, ids, 'openid-worker', 'req-history', assets);
  const recordBefore = Object.values(env.db.data.site_records)[0];
  assert.equal(recordBefore.scheduleSnapshot.version, 1);
  assert.equal(recordBefore.scheduleSnapshot.content, '水电开槽与布管（v1）');

  await env.call('openid-manager', 'updateSchedule', {
    projectId: ids.projectId, scheduleId: ids.scheduleId, expectedVersion: 1,
    requestId: 'req-update-schedule', reason: '虚构测试：调整内容',
    form: { stage: '水电隐蔽工程', trade: '水电', workerUserId: ids.workerUserId,
      startDate: TODAY, endDate: '2026-11-06', expectedDate: '2026-11-06',
      restDays: [], content: '水电开槽与布管（v2）' }
  });
  assert.equal(env.db.data.schedules[ids.scheduleId].version, 2);
  const recordAfter = Object.values(env.db.data.site_records)[0];
  assert.equal(recordAfter.scheduleSnapshot.content, '水电开槽与布管（v1）', '历史快照不随安排变更');
  assert.equal(recordAfter.scheduleSnapshot.version, 1);
  assert.ok(recordAfter.scheduleSnapshot.workerUserId, '底层历史原始字段保留');

  await assert.rejects(directPublish(env, ids, 'openid-worker', 'req-history', assets, { note: '改了内容' }),
    error => error && error.code === 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD');
  const again = await directPublish(env, ids, 'openid-worker', 'req-history', assets);
  assert.equal(again.recovered, true);
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  await assert.rejects(env.call('openid-worker', 'updateSiteRecord', { projectId: ids.projectId }),
    error => error && error.code === 'BAD_INPUT');
  await assert.rejects(env.call('openid-worker', 'deleteSiteRecord', { projectId: ids.projectId }),
    error => error && error.code === 'BAD_INPUT');
});

test('维护状态拒绝：已有 maintenance 与自身停写条件都拒绝发布和上传许可，在途文件只列待清理', async () => {
  const env = setup();
  const ids = await seed(env);
  installSiteProof([ids.projectId]);
  const declared = declaredFor('image');
  const publishBody = { projectId: ids.projectId, requestId: 'req-maint', scheduleId: ids.scheduleId,
    scheduleVersion: 1, trade: '水电', location: '厨房', note: '说明',
    media: [0, 1, 2].map(i => ({ uploadId: `mu_${i}`,
      fileID: `cloud://${TARGET_ENV}/site-records/p/x/mu_${i}.jpg`, declared: declaredFor('image') })) };
  // 1) 已有施工安排 maintenance
  env.db.data.projects[ids.projectId].scheduleWriteMode = 'maintenance';
  const ctx = await env.call('openid-worker', 'getSiteRecordContext', { projectId: ids.projectId });
  assert.equal(ctx.siteRecordWritable.allowed, false);
  await assert.rejects(env.call('openid-worker', 'prepareSiteMediaUpload',
    { projectId: ids.projectId, requestId: 'req-maint', declared, ...{ scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' } }),
  error => error && error.code === 'SITE_RECORD_NOT_WRITABLE');
  await assert.rejects(env.call('openid-worker', 'publishSiteRecord', publishBody),
    error => error && error.code === 'SITE_RECORD_NOT_WRITABLE');
  // 2) 自身 siteRecordWriteMode 独立生效（即使施工安排 ready）
  env.db.data.projects[ids.projectId].scheduleWriteMode = 'ready';
  env.db.data.projects[ids.projectId].siteRecordWriteMode = 'maintenance';
  await assert.rejects(env.call('openid-worker', 'prepareSiteMediaUpload',
    { projectId: ids.projectId, requestId: 'req-maint-2', declared, ...{ scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' } }),
  error => error && error.code === 'SITE_RECORD_NOT_WRITABLE');
  // 3) 在途上传意图：项目转维护后确认被拒，只列出待清理范围、不删对象
  env.db.data.projects[ids.projectId].siteRecordWriteMode = 'ready';
  const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload',
    { projectId: ids.projectId, requestId: 'req-orphan', declared, ...{ scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' } });
  const stored = await env.storage.upload({ cloudPath: prepared.cloudPath, filePath: 'synthetic-orphan',
    openid: 'openid-worker', declared });
  env.db.data.projects[ids.projectId].scheduleWriteMode = 'maintenance';
  await assert.rejects(env.call('openid-worker', 'confirmSiteMediaUpload',
    { projectId: ids.projectId, requestId: 'req-orphan', uploadId: prepared.uploadId,
      fileID: stored.fileID, ...{ scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' } }),
  error => error && error.code === 'SITE_RECORD_NOT_WRITABLE');
  const ctx2 = await env.call('openid-worker', 'getSiteRecordContext', { projectId: ids.projectId });
  assert.equal(ctx2.pendingUploads.length, 1);
  assert.equal(ctx2.pendingUploads[0].cloudPath, prepared.cloudPath);
  assert.equal(ctx2.siteRecordWritable.allowed, false);
  assert.equal(env.storage.objects.has(prepared.cloudPath), true, '本地不实际删除未提交对象');
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
});

test('草稿按可信账号隔离：各自保存、未知不换号、畸形阻断、临时路径失效提示补拍', async () => {
  const env = setup();
  const draft = require('../miniprogram/utils/site-record-draft');
  const declared = declaredFor('image');
  const record = {
    schema: draft.SCHEMA, envId: TARGET_ENV, userId: 'u_synthetic_worker_full_id',
    projectId: 'p_synthetic', requestId: 'req-draft', scheduleId: 's_synthetic', scheduleVersion: 1,
    location: '厨房', note: '说明',
    media: [{ id: 'm1', mediaType: 'image', source: 'camera', path: 'wxfile://missing',
      capturedAt: `${TODAY} 09:30:00`, declared }],
    uploads: [{ mediaId: 'm1', uploadId: 'mu_1', cloudPath: 'site-records/p/x/mu_1.jpg',
      fileID: `cloud://${TARGET_ENV}/site-records/p/x/mu_1.jpg`, declared, status: 'uploaded' }],
    state: 'unknown', publishSent: true,
    publishPayload: { requestId: 'req-draft', scheduleId: 's_synthetic', scheduleVersion: 1,
      location: '厨房', note: '说明',
      media: [{ uploadId: 'mu_1', fileID: `cloud://${TARGET_ENV}/site-records/p/x/mu_1.jpg`, declared }] },
    createdAt: NOW.toISOString(), updatedAt: NOW.toISOString()
  };
  draft.save(record, 'synthetic-legacy-live');
  assert.equal(draft.read().state, 'ok');
  assert.equal(draft.matches(draft.read().record,
    { envId: TARGET_ENV, userId: 'u_other_full_id', projectId: 'p_synthetic' }), false);
  const reNumbered = snapshot => ({ ...snapshot,
    publishPayload: { ...snapshot.publishPayload, requestId: snapshot.requestId } });
  const original = env.drafts.get(DRAFT_KEY);
  const otherScope = { ...record, userId: 'u_other_full_id', requestId: 'req-other' };
  assert.equal(draft.read(otherScope).state, 'none');
  draft.save(reNumbered(otherScope));
  assert.equal(draft.read(otherScope).record.requestId, 'req-other');
  assert.equal(draft.read(record).record.requestId, 'req-draft');
  assert.deepEqual(draft.read(record).record.live.map(item => item.token), ['synthetic-legacy-live']);
  assert.equal(env.drafts.get(DRAFT_KEY), original);
  assert.throws(() => draft.save(reNumbered({ ...record, requestId: 'req-new-number' })),
    error => error && error.code === 'DRAFT_OCCUPIED');
  assert.equal(draft.finish('req-other', { state: 'published' }, record), false);
  assert.equal(draft.finish('req-other', { state: 'published' }, otherScope), true);
  assert.equal(draft.read(otherScope).record.state, 'published');
  assert.equal(draft.finish('req-draft', { state: 'published' }), true);
  const paths = draft.checkPaths(draft.read().record);
  assert.deepEqual(paths.stale, ['m1'], '失效临时路径必须提示补拍');
  env.drafts.set(DRAFT_KEY, '{not-json');
  assert.equal(draft.read().state, 'corrupt');
  assert.throws(() => draft.save(record), error => error && error.code === 'DRAFT_CORRUPT');
  assert.equal(env.drafts.get(DRAFT_KEY), '{not-json', '畸形记录保留不清除');
});

test('历史责任人只改显示映射：完整内部编号不直接展示，原始字段与权限判断不变', async () => {
  const env = setup();
  insertSiteProofForDetail(env);
  // 运行时拼接合成占位编号：源码中不出现完整内部编号字面量。
  const fullId = 'u_' + '0'.repeat(34) + 'fb09ece';
  const revision = { _id: 'sr1', scheduleId: 's_synthetic', projectId: 'p_synthetic',
    beforeVersion: 0, afterVersion: 1, changeType: 'create', reason: '',
    actorLabel: fullId, actorUserId: fullId, createdAt: NOW.toISOString(),
    snapshot: { trade: '水电', stage: '水电隐蔽工程', workerUserId: fullId,
      startDate: TODAY, endDate: TODAY, expectedDate: TODAY, restDays: [],
      content: '内容', status: 'active', version: 1 } };
  const original = JSON.stringify(revision);
  const page = loadDetailWithRevision(revision);
  await wait();
  assert.equal(page.data.revisions.length, 1);
  const row = page.data.revisions[0];
  assert.ok(!JSON.stringify(row).includes(fullId), '展示层不得出现完整内部编号');
  assert.match(row.actorLabel, /成员 b09ece/);
  assert.match(row.snapshot.workerName, /成员 b09ece/);
  assert.equal(JSON.stringify(revision), original, '历史原始字段未被改写');
  const source = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/schedule-detail/schedule-detail.js'), 'utf8');
  assert.ok(source.includes('function safeActorLabel'), '显示映射独立函数');
});

function insertSiteProofForDetail() { /* 详情展示与入口配置无关，保持真实配置关闭 */ }

function loadDetailWithRevision(rev) {
  let definition;
  const base = pageRequire();
  const ctx = {
    require: name => {
      if (name.includes('schedule-client')) return {
        checkEntry: () => ({ allowed: true, envId: TARGET_ENV }),
        getScheduleContext: async () => ({ project: { id: 'p_synthetic', name: '虚构测试项目' },
          isManager: false, trades: [], workers: [] }),
        getSchedule: async () => ({ schedule: { id: 's_synthetic', trade: '水电',
          stage: '水电隐蔽工程', workerUserId: 'u_worker', startDate: TODAY,
          endDate: TODAY, expectedDate: TODAY, restDays: [], content: '内容',
          status: 'active', version: 1 } }),
        listScheduleRevisions: async () => ({ revisions: [rev], pagination: { hasMore: false, nextCursor: null } }),
        cancelSchedule: async () => { throw new Error('should not call'); }
      };
      if (name.includes('schedule-session')) return {
        ensure: async () => ({ userId: 'u_worker', envId: TARGET_ENV,
          projects: [{ id: 'p_synthetic', roles: ['师傅'] }] }),
        peek: () => null, clear: () => {}
      };
      return base(name);
    },
    Page: value => { definition = value; },
    wx: global.wx,
    getApp: () => ({ globalData: {} })
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,
    '../miniprogram/pages/schedule-detail/schedule-detail.js'), 'utf8'), ctx);
  const page = { ...definition, data: { ...definition.data },
    setData(values) { Object.assign(this.data, values); } };
  page.onLoad({ projectId: 'p_synthetic', id: 's_synthetic', mode: 'business' });
  return page;
}

test('真实project页：同项目成员读取同一记录与私有影像，移出后清空展示', async () => {
  const env = setup();
  const ids = await seed(env);
  installSiteProof([ids.projectId]);
  const assets = await directUpload(env, ids, 'openid-worker', 'req-project-page');
  const published = await directPublish(env, ids, 'openid-worker', 'req-project-page', assets);
  env.setOpenid('openid-manager');
  const page = loadPage('project/project.js');
  page.onLoad({ id: ids.projectId, mode: 'site' });
  page.onShow();
  await wait();
  assert.equal(page.data.recordMode, true);
  assert.equal(page.data.siteRecordsEnabled, true);
  assert.equal(page.data.siteRecords.length, 1);
  assert.equal(page.data.siteRecords[0].id, published.recordId);
  assert.ok(!JSON.stringify(page.data.siteRecords).includes(ids.workerUserId));
  assert.equal(page.data.siteRecords[0].scheduleSnapshot.workerLabel.startsWith('成员 '), true);
  page.setData({ tab: 'records' });
  await page.loadMedia({ currentTarget: { dataset: { record: published.recordId } } });
  await wait(40);
  assert.equal(page.data.siteRecords[0].mediaRows.length, 3);
  assert.equal(env.storage.tempCalls.length, 3, '每个影像逐次换取短期链接');
  assert.match(page.data.recordMediaNotice, /已下载副本/);
  assert.ok(page.data.siteRecords[0].mediaRows.every(item => item.url.startsWith('https://synthetic-private.local/')));

  // 移出成员后：授权读取被拒，确定失权时清空业务展示与权限。
  env.db.data.project_members[memberRow(env, ids.managerUserId)].status = 'left';
  await page.loadMedia({ currentTarget: { dataset: { record: published.recordId } } });
  await wait(30);
  assert.equal(page.data.siteRecordsEnabled, false);
  assert.equal(page.data.siteRecords.length, 0);
  assert.equal(page.data.project, null);
});

test('同日多条记录与同工种补充：不误限为唯一责任人，仅正式师傅记录计入当日已更新', async () => {
  const env = setup();
  const ids = await seed(env);
  installSiteProof([ids.projectId]);
  const first = await directUpload(env, ids, 'openid-worker', 'req-same-day-1');
  await directPublish(env, ids, 'openid-worker', 'req-same-day-1', first);
  const second = await directUpload(env, ids, 'openid-worker', 'req-same-day-2');
  await directPublish(env, ids, 'openid-worker', 'req-same-day-2', second);
  assert.equal(Object.values(env.db.data.site_records).length, 2, '同日允许多条记录');
  const ctx1 = await env.call('openid-worker', 'getSiteRecordContext', { projectId: ids.projectId });
  assert.equal(ctx1.todayUpdated, true);

  // 新增另一名「水电」师傅（并非安排里的 workerUserId），也应当可以发布。
  const invitation = await env.call('openid-manager', 'createInvitation',
    { projectId: ids.projectId, role: '师傅', trades: ['水电'] });
  await env.call('openid-worker2', 'applyInvitation', { invitationCode: invitation.invitationCode });
  await env.call('openid-worker2', 'identify');
  const number = (await env.call('openid-worker2', 'requestBindingNumber')).bindingNumber;
  await env.call('openid-manager', 'approveInvitation', { projectId: ids.projectId,
    invitationId: invitation.invitationId, applicantNumber: number });
  const third = await directUpload(env, ids, 'openid-worker2', 'req-same-day-3');
  const published = await directPublish(env, ids, 'openid-worker2', 'req-same-day-3', third);
  assert.ok(published.recordId);
  assert.equal(Object.values(env.db.data.site_records).length, 3);
  assert.ok(Object.values(env.db.data.site_records).every(item => item.kind === 'worker'));
});

test('安排版本/取消/休息日拒绝；明确拒绝后草稿与内容保留，不回落本机假成功', async () => {
  const expected = { version: 'VERSION_MISMATCH', cancelled: 'NO_ACCESS', restday: 'SCHEDULE_NOT_ACTIVE_TODAY' };
  for (const variant of Object.keys(expected)) {
    const env = setup();
    const ids = await seed(env);
    installSiteProof([ids.projectId]);
    const assets = await directUpload(env, ids, 'openid-worker', `req-${variant}`);
    if (variant === 'cancelled') env.db.data.schedules[ids.scheduleId].status = 'cancelled';
    if (variant === 'restday') env.db.data.schedules[ids.scheduleId].restDays = [TODAY];
    await assert.rejects(directPublish(env, ids, 'openid-worker', `req-${variant}`, assets,
      variant === 'version' ? { scheduleVersion: 2 } : {}),
    error => error && error.code === expected[variant]);
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  }
  // 页面级：维护状态导致明确业务拒绝，已填内容与草稿保留。
  const env = setup();
  const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  env.db.data.projects[ids.projectId].scheduleWriteMode = 'maintenance';
  await page.submit();
  await wait(60);
  assert.match(page.data.submitError, /维护状态/);
  assert.equal(page.completed, false);
  const saved = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(saved.state, 'failed');
  assert.equal(saved.media.length, 3);
  assert.equal(saved.note, '虚构测试：今日现场进展说明');
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  assert.equal(env.db.data.records, undefined, '不写入本机示例记录');
});


// ==================== R1：运行时能力不足即技术阻断 ====================

const adapterFactory = require('../cloudfunctions/memberAccess/site-media-service');

test('R1 新事实契约：九项能力全 false，链路不依赖 capabilities/headObject 自证', () => {
  const real = adapterFactory.createCloudStorageAdapter({
    getTempFileURL: async () => ({ fileList: [{ status: 0, tempFileURL: 'https://synthetic.invalid/object' }] })
  });
  const realCaps = real.capabilities();
  assert.equal(realCaps.syntheticSubstitute, false);
  assert.equal(adapterFactory.capabilityCheck(realCaps).sufficient, false);
  assert.ok(adapterFactory.capabilityCheck(realCaps).missing.length >= 6);
  const env = setup();
  // 合成替身同样不再把九项能力填 true；真实边界不存在的物理事实不由替身提供。
  assert.equal(adapterFactory.capabilityCheck(env.storage.capabilities()).sufficient, false);
  const src = fs.readFileSync(path.join(__dirname,
    '../cloudfunctions/memberAccess/site-record-service.js'), 'utf8');
  assert.ok(src.includes('requireMediaPersist'), '新闸门为同源固化服务');
  assert.ok(!src.includes('capabilityCheck(') && !src.includes('assertObjectFacts(') &&
    !src.includes('storage.headObject('), '旧九项能力/headObject 假设已从产品写路径移除');
  const persist = fs.readFileSync(path.join(__dirname,
    '../cloudfunctions/siteMedia/site-media-persist.js'), 'utf8');
  assert.ok(!persist.includes('temp.openid ===') && !persist.includes('temp.contentType ==='),
    '业务归属与内容类型不再由链接自报');
});

test('R1 真实适配器接入：不再因九项能力缺真阻断，但固化事实仍完整且无旁路', async () => {
  const env = setup(); const ids = await seed(env);
  const real = adapterFactory.createCloudStorageAdapter({
    getTempFileURL: async () => ({ fileList: [{ status: 0, tempFileURL: 'https://synthetic.invalid/object' }] })
  });
  env.storage.capabilities = () => real.capabilities();
  // 真实适配能力全 false：新链路仍按同一份字节检测 + 正式候选有界回读完成固化，
  // 不是把九项能力填 true 放行；数据库只保存必要元数据。
  const assets = await directUpload(env, ids, 'openid-worker', 'req-real-adapter',
    { type: 'video', count: 1 });
  assert.equal(assets.length, 1);
  const asset = Object.values(env.db.data.media_assets)[0];
  assert.equal(asset.finalization.state, 'confirmed');
  assert.equal(asset.status, 'confirmed');
  assert.ok(asset.finalFileID && asset.finalCloudPath && asset.objectFacts.fingerprint);
  assert.equal(asset.frozen.bytes, undefined, 'R4：数据库不存媒体 Buffer');
  assert.equal(Buffer.isBuffer(asset.frozen), false, 'R4：数据库不存内容数组');
  // 真实运行时 memberAccess 不注入合成固化配置；旧确认入口不能绕过正式固化。
  const entrySrc = fs.readFileSync(path.join(__dirname,
    '../cloudfunctions/memberAccess/index.js'), 'utf8');
  assert.ok(!entrySrc.includes('siteMediaConfig'), '真实运行时不注入合成配置');
  const serviceSrc = fs.readFileSync(path.join(__dirname,
    '../cloudfunctions/memberAccess/site-record-service.js'), 'utf8');
  assert.ok(serviceSrc.includes('requireMediaPersist()'));
});

test('R1 只替换 headObject（事实缺失）也必须拒绝，不得三项 Verified=false 仍发布', async () => {
  const env = setup();
  const ids = await seed(env);
  const real = adapterFactory.createCloudStorageAdapter({
    getTempFileURL: async () => ({ fileList: [{ status: 0, tempFileURL: 'https://synthetic.invalid/object' }] })
  });
  // 只替换 headObject：能力声明仍由替身提供，但运行时读不到 openid/大小/类型/时长/版本。
  env.storage.headObject = real.headObject.bind(real);
  await assert.rejects(directUpload(env, ids, 'openid-worker', 'req-missing-facts',
    { type: 'video', count: 1, uploadDeclaredOverride: { bytes: 9999, durationSeconds: 90 } }),
  error => error && error.code === 'MEDIA_FACT_UNAVAILABLE');
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  const facts = Object.values(env.db.data.media_assets || {}).map(item => item.objectFacts || {});
  assert.ok(facts.every(item => !item.fingerprint), '缺少必要事实时不得写入已确认结论');
});

test('R1 异环境 fileID 拒绝；确认后对象内容变化发布时拒绝', async () => {
  // 1) 异环境 fileID
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-env', declared: declaredFor('image'),
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    const foreign = `cloud://other-env-synthetic/${prepared.cloudPath}`;
    await assert.rejects(env.call('openid-worker', 'confirmSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-env', uploadId: prepared.uploadId, fileID: foreign,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' }),
    error => error && error.code === 'MEDIA_FILE_ENV_MISMATCH');
  }
  // 2) 确认后「正式候选」对象版本/指纹变化 → 发布拒绝（旧断言替换临时对象路径，
  //    现按新契约：发布只读复核正式候选，临时路径随后变化不影响已固化的同一份字节）。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const assets = await directUpload(env, ids, 'openid-worker', 'req-object-changed');
    const asset = Object.values(env.db.data.media_assets)[0];
    assert.equal(asset.objectFacts.fingerprint,
      `${asset.objectFacts.objectVersion}:${asset.objectFacts.contentHash}:${asset.declared.bytes}:${asset.declared.contentType}`);
    assert.equal(asset.finalization.state, 'confirmed');
    assert.equal(asset.readBack.verified, true);
    assert.equal(env.storage.replaceObject(asset.finalCloudPath,
      { finalBytes: Buffer.alloc(asset.frozen.length, 0x42) }), true);
    await assert.rejects(directPublish(env, ids, 'openid-worker', 'req-object-changed', assets),
      error => error && (error.code === 'MEDIA_READBACK_MISMATCH' ||
        error.code === 'MEDIA_OBJECT_CHANGED'));
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  }
});

// ==================== R2：写准入、事务复核与回执归属 ====================

test('R2 非师傅 / 无当天安排 / 缺 ready / 未认可 schema 一律拒签上传意图', async () => {
  const variants = ['nonWorker', 'restDay', 'noReady', 'unknownReady', 'noSchema', 'badSchema'];
  for (const variant of variants) {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const who = variant === 'nonWorker' ? 'openid-manager' : 'openid-worker';
    if (variant === 'restDay') env.db.data.schedules[ids.scheduleId].restDays = [TODAY];
    if (variant === 'noReady') delete env.db.data.projects[ids.projectId].siteRecordWriteMode;
    if (variant === 'unknownReady') env.db.data.projects[ids.projectId].siteRecordWriteMode = 'paused';
    if (variant === 'noSchema') delete env.db.data.projects[ids.projectId].siteRecordSchemaVersion;
    if (variant === 'badSchema') env.db.data.projects[ids.projectId].siteRecordSchemaVersion = 99;
    const expected = { nonWorker: 'NO_ACCESS', restDay: 'SCHEDULE_NOT_ACTIVE_TODAY',
      noReady: 'SITE_RECORD_NOT_READY', unknownReady: 'SITE_RECORD_NOT_READY',
      noSchema: 'SITE_RECORD_NOT_READY', badSchema: 'SITE_RECORD_NOT_READY' }[variant];
    await assert.rejects(env.call(who, 'prepareSiteMediaUpload', {
      projectId: ids.projectId, requestId: `req-adm-${variant}`, declared: declaredFor('image'),
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' }),
    error => error && error.code === expected, variant);
    assert.equal(Object.values(env.db.data.media_assets || {}).length, 0, variant);
  }
  assert.equal(variants.length, 6);
});

test('R2 事务开始前切 maintenance：prepare 与 confirm 都不得签发/确认', async () => {
  // 1) prepare 事务内复核
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const original = env.db.runTransaction.bind(env.db);
    env.db.runTransaction = async work => {
      env.db.data.projects[ids.projectId].scheduleWriteMode = 'maintenance';
      return original(work);
    };
    await assert.rejects(env.call('openid-worker', 'prepareSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-race-prepare', declared: declaredFor('image'),
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' }),
    error => error && error.code === 'SITE_RECORD_NOT_WRITABLE');
    assert.equal(Object.values(env.db.data.media_assets || {}).length, 0);
  }
  // 2) confirm 事务内复核
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-race-confirm', declared: declaredFor('image'),
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    const stored = await env.storage.upload({ cloudPath: prepared.cloudPath,
      filePath: 'synthetic-race', openid: 'openid-worker', declared: declaredFor('image') });
    const original = env.db.runTransaction.bind(env.db);
    env.db.runTransaction = async work => {
      env.db.data.projects[ids.projectId].scheduleWriteMode = 'maintenance';
      return original(work);
    };
    await assert.rejects(env.call('openid-worker', 'confirmSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-race-confirm', uploadId: prepared.uploadId,
      fileID: stored.fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' }),
    error => error && error.code === 'SITE_RECORD_NOT_WRITABLE');
    const asset = Object.values(env.db.data.media_assets)[0];
    assert.equal(asset.status, 'pending', '停写后不得变成 confirmed');
  }
});

test('R2 上传意图绑定可信用户/项目/安排/版本/工种；回执恢复绑定原用户与内容', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const assets = await directUpload(env, ids, 'openid-worker', 'req-bound');
  const asset = Object.values(env.db.data.media_assets)[0];
  assert.equal(asset.ownerUserId, ids.workerUserId);
  assert.equal(asset.ownerOpenid, 'openid-worker');
  assert.equal(asset.scheduleId, ids.scheduleId);
  assert.equal(asset.scheduleVersion, 1);
  assert.equal(asset.trade, '水电');
  const published = await directPublish(env, ids, 'openid-worker', 'req-bound', assets);
  const receipt = Object.values(env.db.data.site_record_receipts)[0];
  assert.equal(receipt.ownerUserId, ids.workerUserId);
  assert.equal(receipt.ownerOpenid, 'openid-worker');
  assert.ok(receipt.payloadHash);
  // 另一项目成员（管家）重放完整同一请求：不得把他人结果当本人恢复。
  await assert.rejects(directPublish(env, ids, 'openid-manager', 'req-bound', assets),
    error => error && error.code === 'RECEIPT_OWNER_MISMATCH');
  // 本人同号同内容恢复：只读返回既有结果，不重放写入、不新增记录/回执/审计。
  const again = await directPublish(env, ids, 'openid-worker', 'req-bound', assets);
  assert.equal(again.recovered, true);
  assert.equal(again.readOnly, true);
  assert.equal(again.recordId, published.recordId);
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  assert.equal(Object.values(env.db.data.site_record_receipts).length, 1);
  // 安排后来升级不影响只读恢复（不篡改原提交）。
  env.db.data.schedules[ids.scheduleId].version = 2;
  const afterUpgrade = await directPublish(env, ids, 'openid-worker', 'req-bound', assets);
  assert.equal(afterUpgrade.recovered, true);
  assert.equal(afterUpgrade.scheduleVersion, 1);
  // 同号不同内容仍拒绝。
  await assert.rejects(directPublish(env, ids, 'openid-worker', 'req-bound', assets, { note: '改了内容' }),
    error => error && error.code === 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD');
});

// ==================== R3：草稿状态机、跨页恢复与异步边界 ====================

test('R3 上传结果未知跨页面重建：恢复媒体/已确认件/原编号，未知件不重传（R6-a 迁移）', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  env.storage.failUploadAt = 1;
  await page.submit(); await wait(80);
  const saved = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(saved.state, 'failed');
  assert.equal(saved.media.length, 3);
  assert.equal(saved.uploads.length, 2, '已确认件与上传未知原意图都保留');
  assert.equal(saved.uploads[0].status, 'confirmed');
  assert.equal(saved.uploads[1].status, 'upload_unknown');
  assert.equal(saved.uploads[1].fileID, '');
  assert.ok(saved.uploads[1].uploadId && saved.uploads[1].cloudPath);
  assert.equal(saved.publishSent, false, '上传失败不是发布结果未知');
  page.onUnload();
  const next = await readyRecordPage(env, ids);
  assert.equal(next.requestId, saved.requestId, '不得换号');
  assert.equal(next.data.media.length, 3, '重建必须恢复媒体');
  assert.equal(next.data.uploads.length, 2, '重建保留已确认件与上传未知原意图');
  const beforeUploads = env.storage.uploadCalls.length;
  const prepares = env.calls.filter(row => row.data.action === 'prepareSiteMediaUpload').length;
  const firstPath = env.storage.uploadCalls[1].cloudPath;
  const confirmedPath = env.storage.uploadCalls[0].cloudPath;
  await next.submit(); await wait(120);
  assert.equal(next.completed, false, '未知上传保持未决，不静默解锁');
  assert.equal(env.storage.uploadCalls.length, beforeUploads,
    '固化查无结果不证明临时上传未完成：零重传');
  assert.equal(env.storage.uploadCalls[0].cloudPath, confirmedPath, '已确认件路径不变');
  assert.equal(env.storage.uploadCalls[1].cloudPath, firstPath, '未知件不换路径');
  assert.equal(env.calls.filter(row => row.data.action === 'prepareSiteMediaUpload').length,
    prepares, '不重新 prepare、不换号');
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  assert.equal(Object.values(env.db.data.site_record_receipts || {}).length, 0);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).uploads[1].status, 'upload_unknown');
});

test('R3 发布响应丢失后安排升级：重建按原负载同号恢复，不重拼当前页面值', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  env.dropPublishOnce();
  await page.submit(); await wait(80);
  const saved = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(saved.state, 'unknown');
  assert.equal(saved.publishSent, true);
  assert.equal(saved.publishPayload.scheduleVersion, 1);
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  page.onUnload();
  env.db.data.schedules[ids.scheduleId].version = 2;
  const next = await readyRecordPage(env, ids);
  assert.equal(next.data.unknownResult, true);
  assert.equal(next.data.draftLocked, true, '结果未知必须锁定原内容');
  assert.equal(next.requestId, saved.requestId);
  assert.equal(next.data.schedule.version, 1, '不得用当前 v2 覆盖原提交版本');
  const before = env.calls.length;
  await next.submit(); await wait(100);
  const sent = env.calls.slice(before).filter(row => row.data.action === 'publishSiteRecord');
  assert.equal(sent.length, 1, '只发一次原负载 publish，不重新上传、不换号');
  assert.equal(sent[0].data.scheduleVersion, 1);
  assert.equal(JSON.stringify(sent[0].data.media), JSON.stringify(saved.publishPayload.media));
  assert.equal(next.completed, true);
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  assert.equal(env.storage.uploadCalls.length, 3, '不重复上传');
});

test('R3 临时路径失效后补拍：同编号继续完成，不换号不清未知记录', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'video', 1);
  env.holdAction('prepareSiteMediaUpload');
  const pending = page.submit();
  for (let i = 0; i < 30 && !env.held(); i++) await wait(5);
  assert.equal(env.held(), true);
  page.onUnload(); env.release(); await pending;
  const saved = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(saved.state, 'uploading');
  assert.equal(saved.uploads.length, 0);
  env.fileIndex.clear();
  const next = await readyRecordPage(env, ids);
  assert.equal(next.requestId, saved.requestId);
  assert.match(next.data.draftNotice, /补拍/);
  await fillAndCapture(next, 'video', 1);
  const before = env.calls.length;
  await next.submit(); await wait(120);
  assert.ok(env.calls.length > before, '补拍后必须能按提示继续，而不是被旧草稿阻断');
  assert.equal(next.completed, true);
  assert.equal(Object.values(env.db.data.site_records).length, 1);
});

test('R3 最后一个 confirm 期间离页：不得再发起 publish', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'video', 1);
  env.holdAction('confirmSiteMediaUpload');
  const pending = page.submit();
  for (let i = 0; i < 30 && !env.held(); i++) await wait(5);
  assert.equal(env.held(), true);
  page.onUnload(); env.release(); await pending; await wait(30);
  assert.equal(env.calls.filter(row => row.data.action === 'publishSiteRecord').length, 0);
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  // 孤立已确认上传只列待清理，不删除对象；临时对象与正式候选都保留（不覆盖、不重发）。
  const ctx = await env.call('openid-worker', 'getSiteRecordContext', { projectId: ids.projectId });
  assert.equal(ctx.unboundConfirmed.length, 1);
  const finalPaths = [...env.storage.objects.keys()].filter(key => key.startsWith('final/site-records/'));
  const tempPaths = [...env.storage.objects.keys()].filter(key => key.startsWith('temp/site-records/'));
  assert.equal(tempPaths.length, 1);
  assert.equal(finalPaths.length, 1, '正式候选不因离页删除');
  assert.equal(env.storage.objects.size, 2);
});

test('R3 进度写盘失败：零后续上传与发布，草稿保持可修复不锁死', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'video', 1);
  const set = global.wx.setStorageSync; let writes = 0;
  global.wx.setStorageSync = (...args) => {
    if (++writes > 1) throw new Error('synthetic disk full');
    return set(...args);
  };
  await page.submit(); await wait(80);
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0, '不得发布');
  assert.equal(env.calls.filter(row => row.data.action === 'publishSiteRecord').length, 0);
  const saved = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(saved.state, 'uploading', '磁盘不得被写成 unknown 锁死');
  assert.equal(saved.uploads.length, 0);
  assert.match(page.data.submitError, /进度|无法保存/);
  global.wx.setStorageSync = set;
  // 写盘恢复后草稿仍可修复（同号更新），不是永久锁死。
  const draft = require('../miniprogram/utils/site-record-draft');
  assert.equal(draft.read().state, 'ok');
  assert.equal(draft.finish(saved.requestId, { state: 'failed' }), true);
  assert.equal(page.data.unknownResult, false);
});

test('R3 未知结果不换号、不自动重试、不覆盖新请求', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  env.dropPublishOnce();
  await page.submit(); await wait(80);
  const saved = JSON.parse(env.drafts.get(DRAFT_KEY));
  const draft = require('../miniprogram/utils/site-record-draft');
  assert.equal(saved.state, 'unknown');
  assert.throws(() => draft.save({ ...saved, requestId: 'req-swap',
    publishPayload: { ...saved.publishPayload, requestId: 'req-swap' } }),
    error => error && error.code === 'DRAFT_OCCUPIED');
  assert.equal(draft.finish('req-other', { state: 'published' }), false,
    '迟到结果不得覆盖其他请求');
  assert.equal(draft.read().record.requestId, saved.requestId);
  assert.equal(env.calls.filter(row => row.data.action === 'publishSiteRecord').length, 1,
    '不自动重试');
});

// ==================== R4：页面导航、查看/播放、稳定分页 ====================

test('R4 首页→项目(mode=site)→发布页→成员查看 的真实页面链', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const index = loadPage('index/index.js');
  index.onShow();
  assert.equal(index.data.siteRecord.allowed, true);
  assert.equal(index.data.siteRecordProjects.length, 1);
  index.openSiteRecordProject({ currentTarget: { dataset: { id: ids.projectId } } });
  const nav = env.ui.filter(row => row.type === 'navigate').pop();
  assert.match(nav.url, /mode=site/);
  assert.ok(nav.url.includes(ids.projectId));
  const projectPage = loadPage('project/project.js');
  projectPage.onLoad({ id: ids.projectId, mode: 'site' });
  projectPage.onShow(); await wait();
  assert.equal(projectPage.data.recordMode, true);
  assert.equal(projectPage.data.siteRecordsEnabled, true);
  projectPage.publish();
  const nav2 = env.ui.filter(row => row.type === 'navigate').pop();
  assert.match(nav2.url, /mode=site/);
  env.setOpenid('openid-worker');
  const recordPage = loadPage('record/record.js');
  recordPage.onLoad({ projectId: ids.projectId, mode: 'site' }); await wait();
  assert.equal(recordPage.data.cloudMode, true);
  assert.equal(recordPage.data.project.id, ids.projectId);
});

test('R4 默认关闭时首页导航零请求、旧业务入口语义不变', async () => {
  const env = setup(); const ids = await seed(env);
  resetModules();
  const index = loadPage('index/index.js');
  index.onShow();
  assert.equal(index.data.siteRecord.allowed, false);
  assert.equal(index.data.siteRecordProjects.length, 0);
  assert.equal(index.data.business.allowed, false);
  index.openSiteRecordProject({ currentTarget: { dataset: { id: ids.projectId } } });
  assert.equal(env.ui.filter(row => row.type === 'navigate').length, 0);
  assert.equal(env.calls.length, 0);
});

test('R4 云端照片全屏查看与视频原生播放（源码观察 + 页面动作）', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const wxml = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/project/project.wxml'), 'utf8');
  assert.ok(wxml.includes('bindtap="previewSiteMedia"'), '照片须可全屏查看');
  assert.ok(/<video[^>]*src="\{\{media\.url\}\}"[^>]*controls/.test(wxml), '视频须用原生 video 播放短期链接');
  assert.ok(!wxml.includes('视频短期链接已授权'), '不得只用文字代替播放动作');
  const assets = await directUpload(env, ids, 'openid-worker', 'req-view');
  const published = await directPublish(env, ids, 'openid-worker', 'req-view', assets);
  env.setOpenid('openid-manager');
  const page = loadPage('project/project.js');
  page.onLoad({ id: ids.projectId, mode: 'site' }); page.onShow(); await wait();
  await page.loadMedia({ currentTarget: { dataset: { record: published.recordId } } }); await wait(40);
  const rows = page.data.siteRecords[0].mediaRows;
  assert.equal(rows.length, 3);
  page.previewSiteMedia({ currentTarget: { dataset: { record: published.recordId, url: rows[0].url } } });
  const preview = env.ui.filter(row => row.type === 'preview').pop();
  assert.equal(preview.urls.length, 3);
  assert.equal(preview.urls[0], rows[0].url);
});

test('R4 服务端稳定排序分页：101 条不漏最新、游标不重复；页面消费游标', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  env.db.data.site_records = {};
  for (let i = 0; i < 101; i++) {
    env.db.data.site_records['synthetic_' + i] = {
      _id: 'synthetic_' + i, projectId: ids.projectId,
      publishedAt: String(i).padStart(3, '0'), media: [], kind: 'worker',
      scheduleSnapshot: { version: 1, content: '合成' }
    };
  }
  const seen = []; let cursor = 0; let pages = 0;
  while (true) {
    const body = await env.call('openid-manager', 'listSiteRecords',
      { projectId: ids.projectId, cursor, limit: 20 });
    seen.push(...body.records.map(item => item.id));
    pages++;
    if (!body.pagination.hasMore) break;
    cursor = body.pagination.nextCursor;
    assert.ok(pages <= 10, '分页必须有界');
  }
  assert.equal(seen.length, 101, '不能漏掉默认页之外的记录');
  assert.equal(new Set(seen).size, 101, '游标分页不得重复');
  assert.equal(seen[0], 'synthetic_100', '最新记录必须排在最前（服务端稳定排序）');
  assert.equal(seen[100], 'synthetic_0');
  // 页面消费游标：首屏 20 条，逐页追加至 101 条。
  env.setOpenid('openid-manager');
  const page = loadPage('project/project.js');
  page.onLoad({ id: ids.projectId, mode: 'site' }); page.onShow(); await wait();
  assert.equal(page.data.siteRecords.length, 20);
  let guard = 0;
  while (page.data.recordPagination.hasMore && guard++ < 10) {
    await page.loadMoreSiteRecords(); await wait();
  }
  assert.equal(page.data.siteRecords.length, 101);
  assert.equal(new Set(page.data.siteRecords.map(item => item.id)).size, 101);
  assert.equal(page.data.recordPagination.hasMore, false);
});

test('R4 分页刷新/离页/失权时的旧响应不追加并清空展示', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  env.db.data.site_records = {};
  for (let i = 0; i < 25; i++) env.db.data.site_records['synthetic_' + i] = {
    _id: 'synthetic_' + i, projectId: ids.projectId, publishedAt: String(i).padStart(3, '0'),
    media: [], kind: 'worker', scheduleSnapshot: { version: 1 } };
  env.setOpenid('openid-manager');
  const page = loadPage('project/project.js');
  page.onLoad({ id: ids.projectId, mode: 'site' }); page.onShow(); await wait();
  assert.equal(page.data.siteRecords.length, 20);
  page.onUnload();
  await page.loadMoreSiteRecords(); await wait();
  assert.equal(page.data.siteRecords.length, 20, '离页后不得追加');
  // 失权时清空展示与权限。
  const page2 = loadPage('project/project.js');
  page2.onLoad({ id: ids.projectId, mode: 'site' }); page2.onShow(); await wait();
  env.db.data.project_members[memberRow(env, ids.managerUserId)].status = 'left';
  await page2.loadMoreSiteRecords(); await wait(30);
  assert.equal(page2.data.siteRecordsEnabled, false);
  assert.equal(page2.data.siteRecords.length, 0);
  assert.equal(page2.data.project, null);
});

// ==================== R5：导出文件烧入水印并上传 ====================

test('R5 上传的是带时间水印的导出文件，声明事实取自处理后文件', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  page.setData({ location: '厨房、客卫', note: '虚构测试：今日现场进展说明' });
  await page.capture({ currentTarget: { dataset: { type: 'image' } } }); await wait(5);
  const item = page.data.media[0];
  assert.equal(item.watermarkApplied, true);
  assert.ok(item.path.endsWith('.watermarked.jpg'));
  assert.equal(item.declared.bytes, EXPORT_IMAGE_BYTES);
  assert.notEqual(item.path, item.originalPath);
  for (let i = 0; i < 2; i++) { await page.capture({ currentTarget: { dataset: { type: 'image' } } }); await wait(5); }
  assert.equal(page.data.media.length, 3);
  await page.submit(); await wait(120);
  assert.equal(page.completed, true);
  // 三个上传调用都使用导出文件，且对象事实与导出文件声明一致。
  assert.equal(env.storage.uploadCalls.length, 3);
  for (const call of env.storage.uploadCalls) {
    assert.ok(call.filePath.endsWith('.watermarked.jpg'), '上传路径必须是导出文件');
    assert.equal(call.declared.bytes, EXPORT_IMAGE_BYTES);
  }
  const record = Object.values(env.db.data.site_records)[0];
  assert.ok(record.media.every(item => item.watermarkText.includes('拍摄时间')));
  const source = fs.readFileSync(path.join(__dirname, '../miniprogram/utils/site-media.js'), 'utf8');
  assert.ok(source.includes('fillText(photoWatermarkText'), '水印文字必须绘制进像素');
});

test('R5 视频压缩后事实按输出文件取得，只显示时间不烧入画面', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  page.setData({ location: '厨房、客卫', note: '虚构测试：今日现场进展说明' });
  await page.capture({ currentTarget: { dataset: { type: 'video' } } }); await wait(5);
  const item = page.data.media[0];
  assert.equal(item.watermarkApplied, false);
  assert.ok(item.path.endsWith('.vcompressed.mp4'));
  assert.equal(item.declared.bytes, EXPORT_VIDEO_BYTES);
  assert.equal(item.declared.durationSeconds, 15);
  assert.match(item.watermarkText, /录制时间/);
  await page.submit(); await wait(120);
  assert.equal(page.completed, true);
  assert.ok(env.storage.uploadCalls[0].filePath.endsWith('.vcompressed.mp4'));
  assert.equal(env.storage.uploadCalls[0].declared.bytes, EXPORT_VIDEO_BYTES);
});

test('R5 水印/压缩处理失败：保留原素材、阻断提交、零上传', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  page.setData({ location: '厨房、客卫', note: '虚构测试：今日现场进展说明' });
  const original = global.wx.canvasToTempFilePath;
  global.wx.canvasToTempFilePath = async () => { throw new Error('synthetic canvas failure'); };
  await page.capture({ currentTarget: { dataset: { type: 'image' } } }); await wait(5);
  global.wx.canvasToTempFilePath = original;
  assert.equal(page.data.media.length, 1, '原素材必须保留在页面');
  assert.equal(page.data.media[0].processingFailed, true);
  assert.match(page.data.submitError, /处理|导出|水印/);
  const before = env.calls.length;
  await page.submit(); await wait(40);
  assert.equal(env.calls.length - before, 0, '处理失败不得发起任何上传/发布');
  assert.equal(env.storage.uploadCalls.length, 0);
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  // 移除失败项后可正常重拍继续。
  page.removeMedia({ currentTarget: { dataset: { id: page.data.media[0].id } } });
  await fillAndCapture(page, 'image', 3);
  await page.submit(); await wait(120);
  assert.equal(page.completed, true);
});

test('R5 压缩后大小量取失败不得沿用失效声明，停止该影像上传', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  page.setData({ location: '厨房、客卫', note: '虚构测试：今日现场进展说明' });
  const originalManager = global.wx.getFileSystemManager;
  global.wx.getFileSystemManager = () => ({
    accessSync: filePath => { if (!env.fileIndex.has(filePath)) throw missingFileError(); },
    getFileInfo: ({ fail }) => { if (fail) fail(new Error('synthetic size unavailable')); },
    copyFile: ({ success }) => success && success()
  });
  await page.capture({ currentTarget: { dataset: { type: 'image' } } }); await wait(5);
  global.wx.getFileSystemManager = originalManager;
  assert.equal(page.data.media[0].processingFailed, true);
  assert.equal(page.data.media[0].declared.bytes, 2048, '不得沿用处理后的未知大小');
  const before = env.calls.length;
  await page.submit(); await wait(30);
  assert.equal(env.calls.length - before, 0);
  assert.equal(env.storage.uploadCalls.length, 0);
});

// ==================== 源码观察：平台边界与保护口径 ====================

test('源码观察：真实适配器只用官方能力、无新依赖；三个 proof 仍关闭', () => {
  resetModules();
  const front = require('../miniprogram/utils/site-media');
  const proof = require('../miniprogram/config/site-record-proof');
  const entryProof = require('../miniprogram/config/schedule-entry-proof');
  const mvpProof = require('../miniprogram/config/schedule-mvp-check-proof');
  assert.deepEqual(front.MEDIA_RULES, adapterFactory.MEDIA_RULES);
  assert.equal(proof.enabled, false);
  assert.deepEqual(proof.allowedProjectIds, []);
  assert.equal(entryProof.enabled, false);
  assert.equal(mvpProof.enabled, false);
  const adapterSource = fs.readFileSync(path.join(__dirname, '../cloudfunctions/memberAccess/site-media-service.js'), 'utf8');
  assert.ok(adapterSource.includes('getTempFileURL'));
  assert.ok(!adapterSource.includes("require('@"), '不得引入新依赖');
  assert.ok(!/require\(['"]@cloudbase|require\(['"]cos-nodejs/.test(adapterSource));
  assert.ok(adapterSource.includes('factsAvailable: false'), '真实适配器必须显式声明事实不可用');
  const clientSource = fs.readFileSync(path.join(__dirname, '../miniprogram/utils/site-record-client.js'), 'utf8');
  assert.ok(clientSource.includes('STORAGE_CAPABILITY_INSUFFICIENT'));
});

// ==================== S1/S3/S2 草稿生命周期返修回归 ====================

test('S1 两笔连续成功：成功终态允许同作用域开启下一笔，第二笔走新编号', async () => {
  const env = setup(); const ids = await seed(env);
  const page1 = await readyRecordPage(env, ids);
  await fillAndCapture(page1, 'image', 3);
  await page1.submit(); await wait(120);
  assert.equal(page1.completed, true);
  const first = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(first.state, 'published');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  // 成功终态不是未决：新页面明示可开始新的一笔，第二次提交不再被草稿锁阻断。
  const page2 = await readyRecordPage(env, ids);
  assert.match(page2.data.draftNotice, /已发布，可开始新的一笔/);
  assert.equal(page2.data.draftLocked, false);
  assert.notEqual(page2.requestId, first.requestId, '下一笔必须使用新编号');
  await fillAndCapture(page2, 'image', 3);
  await page2.submit(); await wait(120);
  assert.equal(page2.completed, true);
  assert.equal(Object.values(env.db.data.site_records).length, 2, '第二条记录真实入库');
  assert.equal(Object.values(env.db.data.site_record_receipts).length, 2);
  const second = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(second.state, 'published');
  assert.notEqual(second.requestId, first.requestId);
});

test('S1 成功终态不降级：新页核对成功后旧页迟到超时不得改写 published；同号重放拒绝', async () => {
  const env = setup(); const ids = await seed(env);
  const draft = require('../miniprogram/utils/site-record-draft');
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  env.holdAction('publishSiteRecord');
  const running = page.submit();
  for (let i = 0; i < 25 && !env.held(); i++) await wait(20);
  assert.equal(env.held(), true);
  // 新页面恢复未决并用原编号核对成功。
  const page2 = await readyRecordPage(env, ids);
  assert.equal(page2.data.draftLocked, true);
  await page2.submit(); await wait(120);
  assert.equal(page2.completed, true);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published');
  // 旧页面随后超时：持久化成功终态不得被降级回 unknown。
  env.dropPublishOnce();
  env.release();
  await running; await wait(40);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published', '迟到未知不得降级已确认成功');
  assert.equal(draft.finish(page.requestId, { state: 'unknown' }), false, 'published 终态拒绝改写');
  assert.equal(draft.finish(page.requestId, { state: 'failed', publishSent: false, publishPayload: undefined }), false);
  assert.throws(() => draft.save(JSON.parse(env.drafts.get(DRAFT_KEY))),
    error => error && error.code === 'DRAFT_ALREADY_PUBLISHED', '同号已发布拒绝重放');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
});

test('S3 未决失权：NO_ACCESS 核对不清原负载不解锁；失权零展示；恢复资格后同号核对成功', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  env.dropPublishOnce();
  await page.submit(); await wait(80);
  const saved = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(saved.state, 'unknown');
  assert.equal(Object.values(env.db.data.site_records).length, 1, '原提交已入库');
  const publishCalls = () => env.calls.filter(row => row.data.action === 'publishSiteRecord').length;
  // 失权：移出项目成员，重建页面不得展示草稿，本机原负载原样保留。
  env.db.data.project_members[memberRow(env, ids.workerUserId)].status = 'left';
  installSiteProof([ids.projectId]);
  env.setOpenid('openid-worker');
  const blocked = loadPage('record/record.js');
  blocked.onLoad({ projectId: ids.projectId, mode: 'site' });
  await wait();
  assert.equal(blocked.data.project, null, '失权不得展示项目与历史草稿');
  assert.equal(blocked.data.draftLocked, false);
  assert.equal(blocked.data.unknownResult, false);
  const kept = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(kept.state, 'unknown');
  assert.deepEqual(kept.publishPayload, saved.publishPayload, '失权不得清除原负载');
  // 恢复成员资格后重建页面：受控核对模式可达（核对不要求新写准入）。
  env.db.data.project_members[memberRow(env, ids.workerUserId)].status = 'active';
  const page2 = await readyRecordPage(env, ids);
  assert.equal(page2.data.draftLocked, true);
  assert.equal(page2.data.unknownResult, true);
  assert.equal(page2.requestId, saved.requestId, '恢复原编号');
  assert.deepEqual(page2.publishPayload, saved.publishPayload, '恢复原负载');
  // 再次失权时主动核对：NO_ACCESS 发生在回执核对之前，不能证明原提交未生效。
  env.db.data.project_members[memberRow(env, ids.workerUserId)].status = 'left';
  const before = publishCalls();
  await page2.submit(); await wait(80);
  assert.equal(publishCalls(), before + 1, '核对由用户主动触发，不自动重发');
  assert.equal(page2.data.draftLocked, true, '无法确定原结果时保持锁定');
  assert.equal(page2.data.unknownResult, true);
  const after = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(after.state, 'unknown');
  assert.deepEqual(after.publishPayload, saved.publishPayload, 'NO_ACCESS 核对不得清原负载');
  assert.match(page2.data.submitError, /无法确认上次提交结果|原编号/);
  // 恢复资格后同号核对：回执只读恢复成功，仍只有一条正式记录。
  env.db.data.project_members[memberRow(env, ids.workerUserId)].status = 'active';
  await page2.submit(); await wait(100);
  assert.equal(page2.completed, true);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
});

test('S2 停写/取消安排后完整页面恢复路径：受控核对可达，回执只读恢复成功', async () => {
  for (const variant of ['maintenance', 'cancelled']) {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'image', 3);
    env.dropPublishOnce();
    await page.submit(); await wait(80);
    const saved = JSON.parse(env.drafts.get(DRAFT_KEY));
    assert.equal(saved.state, 'unknown');
    assert.equal(Object.values(env.db.data.site_records).length, 1);
    if (variant === 'maintenance') env.db.data.projects[ids.projectId].siteRecordWriteMode = 'maintenance';
    else env.db.data.schedules[ids.scheduleId].status = 'cancelled';
    // 重建页面：新写门槛前先恢复未决草稿，进入受控核对模式。
    installSiteProof([ids.projectId]);
    env.setOpenid('openid-worker');
    const page2 = loadPage('record/record.js');
    page2.onLoad({ projectId: ids.projectId, mode: 'site' });
    await wait();
    assert.equal(page2.data.project.id, ids.projectId, '停写/取消安排不得阻断页面恢复');
    assert.equal(page2.data.draftLocked, true);
    assert.equal(page2.data.unknownResult, true);
    assert.equal(page2.data.requestId, saved.requestId);
    assert.ok(page2.data.media.length >= 1, '已确认影像复用展示');
    assert.ok(page2.data.draftNotice.includes('原提交编号与原负载已锁定'));
    await page2.submit(); await wait(100);
    assert.equal(page2.completed, true, '回执核对不要求解除停写或恢复安排');
    const finished = JSON.parse(env.drafts.get(DRAFT_KEY));
    assert.equal(finished.state, 'published');
    assert.equal(finished.requestId, saved.requestId, '同号核对');
    assert.equal(Object.values(env.db.data.site_records).length, 1, '始终只有一条正式记录');
    assert.equal(env.calls.filter(row => row.data.action === 'publishSiteRecord').length, 2, '无自动重发');
  }
});

test('S3-a 核对阶段不提供按码解锁：页面内负载改写不参与核对，原请求恢复只用同一冻结负载', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  // 页面加载后再 require：避免提前缓存真实 proof 配置。
  const client = require('../miniprogram/utils/site-record-client');
  assert.equal(client.provesNotCommitted, undefined, '核对阶段不再提供按错误码证明未生效的分类');
  assert.equal(client.PROVABLE_NOT_COMMITTED_CODES, undefined);
  const clientSource = fs.readFileSync(path.join(__dirname, '../miniprogram/utils/site-record-client.js'), 'utf8');
  assert.ok(!clientSource.includes('PROVABLE_NOT_COMMITTED_CODES'), '不得保留可解锁码表');
  const recordSource = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/record/record.js'), 'utf8');
  assert.ok(!recordSource.includes('provesNotCommitted'), '核对分支不得再按码解锁');
  await fillAndCapture(page, 'image', 3);
  // 原请求已入库但响应丢失 → 本机未决；持久化的是原冻结负载。
  env.dropPublishOnce();
  await page.submit(); await wait(80);
  const frozen = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(frozen.state, 'unknown');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  // 重建页面恢复原编号/原负载；把页面内存负载改坏，验证它绝不充当原请求恢复正例。
  const retryPage = await readyRecordPage(env, ids);
  assert.equal(retryPage.data.draftLocked, true);
  assert.equal(retryPage.requestId, frozen.requestId);
  retryPage.publishPayload = { ...retryPage.publishPayload,
    media: retryPage.publishPayload.media.map((item, index) => index === 0
      ? { ...item, declared: { ...item.declared, bytes: -1 } } : item) };
  await retryPage.submit(); await wait(100);
  // 核对发送体必须仍是磁盘冻结负载（不是改坏值），且按回执只读恢复成功。
  const published = env.calls.filter(row => row.data.action === 'publishSiteRecord');
  assert.equal(published.length, 2, '仅用户主动核对一次，不自动重发');
  assert.equal(published[1].data.media[0].declared.bytes,
    frozen.publishPayload.media[0].declared.bytes, '核对不得使用页面内改写的负载');
  assert.equal(JSON.stringify(published[1].data), JSON.stringify(published[0].data), '同号同负载');
  assert.deepEqual(retryPage.publishPayload, frozen.publishPayload, '页面负载已回到冻结负载');
  assert.equal(retryPage.completed, true);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published');
  assert.equal(Object.values(env.db.data.site_records).length, 1, '回执恢复不新增记录');
});

// ==================== S3-a：回执查询之后的事务交错（两种完成顺序成组） ====================

// 同一根因的两个方向：原请求成功/核对恢复、核对成功/原请求恢复。
// 仅控制内存 DB 两笔同号 publish 进入事务的时序，不伪造服务端错误、回执或已提交记录。
// 新契约：publish 在事务内重新查本人回执，同号同负载只读恢复，故后完成的一笔不再因
// 资产已绑定被 MEDIA_NOT_CONFIRMED 拒绝；安全断言改为「仅一份记录/回执/资产绑定 + 成功终态不降级」。
for (const order of ['original-first', 'retry-first']) {
  test(`S3-a 交错恢复（${order}）：事务内回执只读恢复，同号两方向交错仅一份记录/回执/资产绑定`, async () => {
    const env = setup(); const ids = await seed(env);
    const firstWin = order === 'original-first';
    const first = await readyRecordPage(env, ids);
    await fillAndCapture(first, 'video', 1);
    const runTransaction = env.db.runTransaction.bind(env.db);
    const call = global.wx.cloud.callFunction;
    let publishOrdinal = 0;
    const releases = [];
    const observedCodes = [];
    global.wx.cloud.callFunction = async args => {
      if (args.data.action === 'publishSiteRecord') publishOrdinal += 1;
      const response = await call(args);
      if (args.data.action === 'publishSiteRecord') observedCodes.push(response.result.code || 'OK');
      return response;
    };
    env.db.runTransaction = async work => {
      // 到达事务入口时两笔都已完成事务外回执查询（均为空）。
      if (publishOrdinal === 1 || publishOrdinal === 2) {
        const ordinal = publishOrdinal;
        await new Promise(resolve => { releases[ordinal] = resolve; });
      }
      return runTransaction(work);
    };
    const waitFor = async fn => {
      for (let i = 0; i < 100 && !fn(); i++) await wait(5);
      assert.ok(fn(), '交错阶段未按预期到达，停止');
    };
    const publishCalls = () => env.calls.filter(row => row.data.action === 'publishSiteRecord');
    const boundAssets = () => Object.values(env.db.data.media_assets || {})
      .filter(item => item.recordId).length;
    const original = first.submit();
    await waitFor(() => !!releases[1]);
    assert.equal(Object.keys(env.db.data.site_record_receipts || {}).length, 0);
    const frozen = JSON.parse(env.drafts.get(DRAFT_KEY));
    assert.equal(frozen.publishSent, true);
    first.onUnload();
    const retryPage = await readyRecordPage(env, ids);
    assert.equal(retryPage.data.draftLocked, true);
    assert.equal(retryPage.requestId, frozen.requestId);
    assert.deepEqual(retryPage.publishPayload, frozen.publishPayload, '恢复同一冻结负载');
    const retry = retryPage.submit();
    await waitFor(() => !!releases[2]);
    assert.equal(Object.keys(env.db.data.site_record_receipts || {}).length, 0, '两笔都先查到空回执');
    assert.equal(publishCalls().length, 2);
    assert.equal(JSON.stringify(publishCalls()[0].data), JSON.stringify(publishCalls()[1].data), '同号同负载');
    // 先完成的一笔正式提交成功但响应丢失；后完成的一笔在事务内命中同号回执，只读恢复。
    const winner = firstWin ? 1 : 2;
    const loser = firstWin ? 2 : 1;
    env.dropPublishOnce();
    releases[winner]();
    await (firstWin ? original : retry);
    assert.equal(Object.values(env.db.data.site_records).length, 1, '成功方已入库');
    assert.equal(Object.values(env.db.data.site_record_receipts).length, 1);
    assert.equal(boundAssets(), 1, '资产绑定恰好一份');
    const epochAfterWinner = env.db.data.projects[ids.projectId].siteRecordEpoch;
    assert.equal(epochAfterWinner, 1, 'projects.siteRecordEpoch 真实递增一次');
    const afterWinner = JSON.parse(env.drafts.get(DRAFT_KEY));
    assert.equal(afterWinner.requestId, frozen.requestId);
    assert.equal(JSON.stringify(afterWinner.publishPayload), JSON.stringify(frozen.publishPayload),
      '成功响应丢失不得清负载');
    assert.equal(afterWinner.publishSent, true);
    const beforeLoser = env.drafts.get(DRAFT_KEY);
    releases[loser]();
    await (firstWin ? retry : original);
    await wait(30);
    // 事务内重新查本人回执：后完成的一笔同号同负载只读恢复，不再被资产绑定拒绝，
    // 也不产生第二份记录/回执/资产绑定或第二次 epoch 递增。
    assert.deepEqual(observedCodes, ['OK'], '后完成的一笔在事务内只读恢复');
    assert.equal(Object.values(env.db.data.site_records).length, 1, '正式记录仍仅1条');
    assert.equal(Object.values(env.db.data.site_record_receipts).length, 1);
    assert.equal(boundAssets(), 1, '资产绑定不重复');
    assert.equal(env.db.data.projects[ids.projectId].siteRecordEpoch, epochAfterWinner,
      '事务内只读恢复零写');
    assert.equal(publishCalls().length, 2, '无自动发送');
    const after = JSON.parse(env.drafts.get(DRAFT_KEY));
    assert.equal(after.requestId, frozen.requestId, '编号不变');
    assert.equal(JSON.stringify(after.publishPayload), JSON.stringify(frozen.publishPayload), '原负载字节保留');
    assert.equal(after.state, 'published', '同号恢复为成功终态，不降级为未知');
    if (firstWin) {
      assert.notEqual(env.drafts.get(DRAFT_KEY), beforeLoser, '成功恢复确实落盘');
      assert.equal(retryPage.completed, true, '活动页正常完成');
      assert.equal(retryPage.data.draftLocked, false);
      assert.equal(retryPage.data.unknownResult, false);
      assert.equal(retryPage.data.saving, false, '忙状态已收尾，后续按钮可用');
    } else {
      // 活动页是响应丢失方：迟到成功来自已卸载页，不得改写活动页状态。
      assert.equal(retryPage.completed, false);
      assert.equal(retryPage.data.draftLocked, true, '活动页不解锁');
      assert.equal(retryPage.data.unknownResult, true);
      assert.equal(retryPage.data.requestId, frozen.requestId, '锁定卡片仍回读原编号');
      assert.match(retryPage.data.submitError, /原编号/);
    }
    // 重建页从磁盘 published 终态恢复：不锁死、可换编号开启下一笔；不自动发送。
    const rebuilt = await readyRecordPage(env, ids);
    assert.equal(rebuilt.data.draftLocked, false);
    assert.equal(rebuilt.data.unknownResult, false);
    assert.notEqual(rebuilt.requestId, frozen.requestId, '新一笔必须换编号');
    assert.equal(publishCalls().length, 2, '重建不自动发送');
    assert.equal(Object.values(env.db.data.site_records).length, 1, '始终仅1条正式记录');
    assert.equal(Object.values(env.db.data.site_record_receipts).length, 1);
  });
}

test('S3-a 草稿迁移守卫：已发送未决拒绝清负载与解除冻结，成功终态不被降级', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  env.dropPublishOnce();
  await page.submit(); await wait(80);
  const draft = require('../miniprogram/utils/site-record-draft');
  const before = env.drafts.get(DRAFT_KEY);
  assert.equal(JSON.parse(before).state, 'unknown');
  assert.equal(draft.finish(page.requestId, { state: 'failed', publishSent: false, publishPayload: undefined }), false);
  assert.equal(draft.finish(page.requestId, { state: 'failed', publishSent: false }), false);
  assert.equal(draft.finish(page.requestId, { state: 'failed', publishPayload: undefined }), false);
  assert.equal(env.drafts.get(DRAFT_KEY), before, '拒绝清负载的补丁零写入');
  assert.equal(draft.finish(page.requestId, { state: 'unknown' }), true, '保持未决允许');
  assert.equal(draft.finish(page.requestId, { state: 'published' }), true, '核对成功可终结');
  assert.equal(draft.finish(page.requestId, { state: 'failed', publishSent: false, publishPayload: undefined }), false,
    '成功终态不降级');
});

test('S3-a 发送前传输失败仍可编辑：未发送不得按未知结果伪装成未决', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  // prepare 阶段网络超时：publish 尚未发送，磁盘没有冻结负载。
  const originalCall = global.wx.cloud.callFunction;
  global.wx.cloud.callFunction = async args => {
    if (args.data.action === 'prepareSiteMediaUpload') {
      throw Object.assign(new Error('request timeout'), { code: 'TIMEOUT' });
    }
    return originalCall(args);
  };
  await page.submit(); await wait(60);
  global.wx.cloud.callFunction = originalCall;
  const saved = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(saved.state, 'failed', '发送前的可修复失败允许编辑');
  assert.equal(saved.publishPayload, undefined);
  assert.equal(page.data.draftLocked, false);
  assert.equal(page.data.unknownResult, false);
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  // 传输恢复后同一页面继续提交成功。
  await page.submit(); await wait(120);
  assert.equal(page.completed, true);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
});

test('S3-a 回执查询后的准入拒绝也保持锁定，恢复写权限后主动核对成功', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  // 首发请求未到达服务端（无入库、无回执），传输层超时 → 未决。
  const originalCall = global.wx.cloud.callFunction;
  global.wx.cloud.callFunction = async args => {
    if (args.data.action === 'publishSiteRecord') {
      throw Object.assign(new Error('request timeout'), { code: 'TIMEOUT' });
    }
    return originalCall(args);
  };
  await page.submit(); await wait(80);
  global.wx.cloud.callFunction = originalCall;
  const frozen = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(frozen.state, 'unknown');
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  // 项目转停写后重建：受控核对仍可达，核对请求在事务前被准入拒绝。
  env.db.data.projects[ids.projectId].siteRecordWriteMode = 'maintenance';
  installSiteProof([ids.projectId]);
  env.setOpenid('openid-worker');
  const retryPage = loadPage('record/record.js');
  retryPage.onLoad({ projectId: ids.projectId, mode: 'site' });
  await wait();
  assert.equal(retryPage.data.draftLocked, true);
  await retryPage.submit(); await wait(80);
  const after = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(after.state, 'unknown');
  assert.equal(JSON.stringify(after.publishPayload), JSON.stringify(frozen.publishPayload), '准入拒绝不清原负载');
  assert.equal(after.requestId, frozen.requestId);
  assert.equal(retryPage.data.draftLocked, true, '准入拒绝不解锁');
  assert.match(retryPage.data.submitError, /无法确认上次提交结果|原编号/);
  assert.equal(env.calls.filter(row => row.data.action === 'publishSiteRecord').length, 1, '仅主动核对一次，无自动重发');
  // 恢复写权限后再次主动核对：同一冻结负载完成提交，记录仍仅1条。
  env.db.data.projects[ids.projectId].siteRecordWriteMode = 'ready';
  await retryPage.submit(); await wait(100);
  assert.equal(retryPage.completed, true);
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  assert.equal(env.calls.filter(row => row.data.action === 'publishSiteRecord').length, 2);
});

test('S3-a 首发阶段可修复业务拒绝仍允许编辑，不一概锁死正常草稿', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  env.db.data.projects[ids.projectId].scheduleWriteMode = 'maintenance';
  await page.submit(); await wait(60);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'failed', '首发可修复错误仍解锁重编');
  assert.equal(page.data.draftLocked, false);
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  env.db.data.projects[ids.projectId].scheduleWriteMode = 'ready';
  await page.submit(); await wait(120);
  assert.equal(page.completed, true);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
});

// ============ 12. 媒体固化与授权查看接线（任务书 §4 一次集中验收） ============
// 页面→真实客户端→memberAccess/siteMedia 真实处理器→同源固化服务→内存 DB/合成边界。
// SDK/HTTPS/fs/子进程/规则均为本地合成替身，不冒充平台可用；真实入口恒阻断。

const SITE_MEDIA_ROOT = path.join(__dirname, '../cloudfunctions/siteMedia');
const MEMBER_ROOT = path.join(__dirname, '../cloudfunctions/memberAccess');
const sitePersist = require('../cloudfunctions/siteMedia/site-media-persist');
const sitePolicy = require('../cloudfunctions/siteMedia/policy');
const bounded = require('../cloudfunctions/siteMedia/bounded-read');

function mediaAsset(env) { return Object.values(env.db.data.media_assets || {})[0]; }
function finalObjects(env) {
  return [...env.storage.objects.keys()].filter(key => key.startsWith('final/site-records/'));
}
// 通过稳定的「prepare→临时上传→siteMedia 确认」链预备一件正式候选。
async function prepareAndConfirm(env, ids, requestId, overrides = {}) {
  env.setOpenid('openid-worker');
  const declared = declaredFor(overrides.type || 'image', overrides.declared || {});
  const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
    projectId: ids.projectId, requestId, declared,
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  const stored = await env.storage.upload({ cloudPath: prepared.cloudPath,
    filePath: `synthetic-${requestId}`, openid: 'openid-worker', declared });
  const result = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
    projectId: ids.projectId, requestId, uploadId: prepared.uploadId, fileID: stored.fileID,
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  return { prepared, stored, declared, result };
}

test('§4 源码观察：两个包源码同源、自包含可解析、动作白名单、真实入口默认关闭', () => {
  const pairs = [
    ['site-media-persist.js', 'site-media-persist.js'],
    ['site-media-access.js', 'access.js']
  ];
  for (const [from, to] of pairs) {
    const a = fs.readFileSync(path.join(MEMBER_ROOT, from));
    const b = fs.readFileSync(path.join(SITE_MEDIA_ROOT, to));
    assert.equal(a.equals(b), true, `${from} 与 siteMedia/${to} 必须逐字节同源`);
  }
  // 包内所有 require 目标都在包内或为 node 内置/SDK；不得加载 memberAccess 完整管理接口。
  for (const file of ['index.js', 'config.js', 'policy.js', 'bounded-read.js',
    'site-media-persist.js', 'access.js', 'probe.js', 'probe-policy.js']) {
    const src = fs.readFileSync(path.join(SITE_MEDIA_ROOT, file), 'utf8');
    for (const m of src.matchAll(/require\(['"]([^'"]+)['"]\)/g)) {
      const ref = m[1];
      assert.ok(ref.startsWith('./') || ref.startsWith('node:') || ref === 'wx-server-sdk',
        `siteMedia/${file} 不得跨目录依赖 ${ref}`);
      if (ref.startsWith('./')) {
        const target = ref.slice(2).endsWith('.js') ? ref.slice(2) : ref.slice(2) + '.js';
        assert.ok(fs.existsSync(path.join(SITE_MEDIA_ROOT, target)),
          `包内 require 目标缺失 ${ref}`);
      }
    }
    assert.ok(!src.includes('assignManager') && !src.includes('createProject') &&
      !src.includes('removeMember') && !src.includes('reviewIssue'),
    `siteMedia/${file} 不得把旧完整管理接口作为可调用面`);
  }
  assert.deepEqual([...sitePolicy.ACTIONS],
    ['confirmSiteMediaUpload', 'getSiteMediaUploadResult'], '动作白名单仅 2 个');
  const realConfig = require('../cloudfunctions/siteMedia/config');
  assert.equal(realConfig.enabled, false);
  assert.equal(realConfig.envId, '');
  assert.equal(realConfig.probeBinarySha256, '');
  assert.equal(realConfig.rulesCandidate.enabled, false, '规则候选默认不生效');
  assert.equal(realConfig.rulesCandidate.appliesTo, 'environment', '规则为环境级影响');
  assert.match(realConfig.rulesCandidate.firstUploadOwnership, /UNVERIFIED/);
  assert.match(realConfig.rulesCandidate.knownPathPreemption, /UNVERIFIED/);
  assert.equal(realConfig.platform.rulesVerified, false);
  assert.equal(realConfig.platform.tempUrlHostVerified, false);
  assert.equal(realConfig.platform.imageParamsVerified, false);
  // 真实 main 在装载 SDK/远端读写之前拒绝，零副作用。
  const entry = require('../cloudfunctions/siteMedia/index.js');
  assert.equal(entry.policy.preflight({ config: realConfig, event: { action: 'confirmSiteMediaUpload' } }).code,
    'ENTRY_DISABLED');
  assert.equal(entry.policy.preflight({ config: realConfig, event: { action: 'assignManager' } }).code,
    'ENTRY_DISABLED');
});

test('§4 默认与权限：真实入口关闭零副作用；动作/事件输入/身份/异桶/错意图/跨项目/移出成员拒绝', async () => {
  const realConfig = require('../cloudfunctions/siteMedia/config');
  const entry = require('../cloudfunctions/siteMedia/index.js');
  const closed = await entry.main({ action: 'confirmSiteMediaUpload', uploadId: 'x' });
  assert.equal(closed.code, 'ENTRY_DISABLED');
  assert.equal(closed.facts.attempted, null, '未观察事实保持未知');
  // 缺关键配置（锁定的程序/主机/规则）在远端读写前拒绝。
  const incomplete = { ...realConfig, enabled: true, envId: 'synthetic-env',
    probeBinarySha256: 'x', probeBinaryExpectedSize: 1 };
  assert.equal(sitePolicy.preflight({ config: incomplete,
    event: { action: 'confirmSiteMediaUpload' } }).code, 'DEPENDENCY_NOT_LOCKED');
  // 伪造身份：APPID 不符 / 缺 OPENID 一律拒绝。
  const env = setup(); const ids = await seed(env);
  assert.equal(sitePolicy.identityOf({ APPID: 'wrong-app', OPENID: 'openid-worker' }).code,
    'IDENTITY_UNAVAILABLE');
  assert.equal(sitePolicy.identityOf({ APPID, OPENID: '' }).code, 'IDENTITY_UNAVAILABLE');
  // event 自报 URL/摘要/路径/命令/身份一律拒绝（confirm 只允许 fileID 作一致性校验）。
  for (const key of ['url', 'sha256', 'cloudPath', 'attemptId', 'command', 'OPENID', 'env', 'bucket']) {
    const bad = { action: 'confirmSiteMediaUpload', [key]: 'evil' };
    assert.equal(sitePolicy.preflight({ config: env.mediaConfig, event: bad }).code,
      'EVENT_INPUT_FORBIDDEN', key);
  }
  assert.equal(sitePolicy.preflight({ config: env.mediaConfig,
    event: { action: 'getSiteMediaUploadResult', fileID: 'cloud://evil/x' } }).code,
  'EVENT_INPUT_FORBIDDEN', '结果核对不接受 fileID');
  assert.equal(sitePolicy.preflight({ config: env.mediaConfig,
    event: { action: 'reportIssue' } }).code, 'ACTION_NOT_ALLOWED');
  // 平台依据按媒体类型分支：照片缺图片参数依据继续阻断，视频不受照片缺项影响。
  const noImage = { ...env.mediaConfig,
    platform: { ...env.mediaConfig.platform, imageParamsVerified: false } };
  assert.equal(sitePolicy.platformGate({ config: noImage, mediaType: 'image' }).code,
    'IMAGE_FORMAT_NOT_VERIFIED');
  assert.equal(sitePolicy.platformGate({ config: noImage, mediaType: 'video' }).ok, true);
  // fileID 来源：env + bucket + 完整路径逐项精确绑定；同环境错桶也必须拒绝。
  {
    const p = await prepareAndConfirm(env, ids, 'req-bucket');
    assert.equal(p.result.status, 'confirmed');
    const asset = mediaAsset(env);
    const checkSource = (c, code, m) => { if (!c) throw Object.assign(new Error(m), { code }); };
    assert.throws(() => sitePersist.assertSource(
      `cloud://${TARGET_ENV}.other-bucket/${asset.cloudPath}`,
      { expectedEnv: TARGET_ENV, expectedBucket: SYNTHETIC_BUCKET,
        expectedCloudPath: asset.cloudPath, check: checkSource }),
    error => error && error.code === 'MEDIA_FILE_BUCKET_MISMATCH', '同环境错桶必须拒绝');
    const parsed = sitePersist.assertSource(
      `cloud://${TARGET_ENV}.${SYNTHETIC_BUCKET}/${asset.cloudPath}`,
      { expectedEnv: TARGET_ENV, expectedBucket: SYNTHETIC_BUCKET,
        expectedCloudPath: asset.cloudPath, check: checkSource });
    assert.equal(parsed.env, TARGET_ENV);
    assert.equal(parsed.bucket, SYNTHETIC_BUCKET);
    assert.equal(parsed.cloudPath, asset.cloudPath);
    assert.throws(() => sitePersist.assertSource(`cloud://other-env/${asset.cloudPath}`,
      { expectedEnv: TARGET_ENV, expectedCloudPath: asset.cloudPath, check: checkSource }),
    error => error && error.code === 'MEDIA_FILE_ENV_MISMATCH', '异环境拒绝');
    assert.throws(() => sitePersist.assertSource(`cloud://${TARGET_ENV}/final/other.jpg`,
      { expectedEnv: TARGET_ENV, expectedCloudPath: asset.cloudPath, check: checkSource }),
    error => error && error.code === 'MEDIA_FILE_MISMATCH', '异路径拒绝');
  }
  // 错意图/跨项目：别人的 uploadId 与跨项目编号均被拒绝，零外部写。
  const before = env.boundaries.writeFinalCalls.length;
  const other = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
    projectId: ids.projectId, requestId: 'req-no-intent', uploadId: 'mu_does_not_exist',
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  assert.equal(other.code, 'MEDIA_INTENT_NOT_FOUND');
  const cross = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
    projectId: 'p_other_synthetic', requestId: 'req-cross', uploadId: 'mu_none',
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  assert.equal(cross.code, 'MEDIA_INTENT_NOT_FOUND');
  // 移出成员后：只读恢复仍需当前访问权；确认新写被拒。
  const p2 = await prepareAndConfirm(env, ids, 'req-member-left');
  assert.equal(p2.result.status, 'confirmed');
  env.db.data.project_members[memberRow(env, ids.workerUserId)].status = 'left';
  const after = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
    projectId: ids.projectId, requestId: 'req-member-left', uploadId: p2.prepared.uploadId,
    fileID: p2.stored.fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  assert.equal(after.code, 'NO_ACCESS');
  const resultAfter = await env.siteMediaHandler({ action: 'getSiteMediaUploadResult',
    projectId: ids.projectId, requestId: 'req-member-left', uploadId: p2.prepared.uploadId });
  assert.equal(resultAfter.code, 'NO_ACCESS');
  assert.equal(env.boundaries.writeFinalCalls.length, before + 1, '拒绝路径零新增正式写');
  // 旧 memberAccess 确认入口收敛到同一固化逻辑：不得保留可绕过正式固化的写路径。
  const src = fs.readFileSync(path.join(MEMBER_ROOT, 'site-record-service.js'), 'utf8');
  assert.match(src, /mediaPersist\.confirm/, '旧入口必须委托同源固化服务');
  assert.ok(!src.includes("status: 'confirmed', fileID: event.fileID, confirmedAt"),
    '不得保留 headObject 自证后直接写 confirmed 的旁路');
});

test('§4 SDK及包：真实 SDK 整字段 set 序列化语义，null→对象不用 set 必失败', async () => {
  assert.equal(isSetFieldCommand(sdkSetField({ state: 'frozen' })), true);
  assert.equal(isSetFieldCommand({ state: 'frozen' }), false);
  // 普通嵌套对象在 null 上创建子字段失败（真实平台日志同款）。
  const plainDb = new MemoryDb({ media_assets: { mu1: { finalization: null } } });
  await assert.rejects(
    plainDb.collection('media_assets').doc('mu1').update({
      data: { finalization: { state: 'frozen' } } }),
  /Cannot create field 'state' in element \{finalization: null\}/);
  assert.equal(plainDb.data.media_assets.mu1.finalization, null, '失败不留半成品');
  // 整字段 set 命令才整字段替换（真实 SDK 的 {$set:{字段:值}}）。
  await plainDb.collection('media_assets').doc('mu1').update({
    data: { finalization: sdkSetField({ state: 'frozen', attemptId: 'att1' }) } });
  assert.deepEqual(plainDb.data.media_assets.mu1.finalization,
    { state: 'frozen', attemptId: 'att1' });
  // 产品确认路径确实发出整字段 set（finalization 从 null→对象）。
  const env = setup(); const ids = await seed(env);
  const p = await prepareAndConfirm(env, ids, 'req-set-field');
  assert.equal(p.result.status, 'confirmed');
  assert.equal(mediaAsset(env).finalization.state, 'confirmed');
  assert.equal(mediaAsset(env).readBack.verified, true);
  const serviceSrc = fs.readFileSync(path.join(MEMBER_ROOT, 'service.js'), 'utf8');
  assert.match(serviceSrc, /siteMediaSetField/);
  const persistSrc = fs.readFileSync(path.join(MEMBER_ROOT, 'site-media-persist.js'), 'utf8');
  assert.ok(persistSrc.includes('finalization: frozenPatch') &&
    persistSrc.includes('finalization: patch') &&
    persistSrc.includes("setField({ state: 'confirmed'"),
  '冻结与恢复/正常确认都必须用整字段 set');
});

test('§4 内容：非法/超长/错误流停止；检测A上传A（临时路径变B仍是A）；格式/大小/60秒门槛', async () => {
  // 有界读取策略：主机白名单、HTTPS、无凭据、长度/编码、累计限额立即停止。
  const cfg = { ...require('../cloudfunctions/siteMedia/config'),
    platform: { tempUrlHostAllowlist: ['files.example.local'] },
    tempPrefix: 'temp/site-records', finalPrefix: 'final/site-records',
    maxFileBytes: 20 * 1024 * 1024 };
  assert.equal(bounded.buildReadPlan({ url: 'http://files.example.local/a',
    config: cfg, cloudPath: 'temp/site-records/p/r/u.jpg' }), null, '非 HTTPS 拒绝');
  assert.equal(bounded.buildReadPlan({ url: 'https://evil.local/temp/site-records/p/r/u.jpg',
    config: cfg, cloudPath: 'temp/site-records/p/r/u.jpg' }), null, '异主机拒绝');
  assert.equal(bounded.buildReadPlan({ url: 'https://user:pw@files.example.local/temp/site-records/p/r/u.jpg',
    config: cfg, cloudPath: 'temp/site-records/p/r/u.jpg' }), null, '含凭据拒绝');
  const plan = bounded.buildReadPlan({ url: 'https://files.example.local/temp/site-records/p/r/u.jpg',
    config: cfg, cloudPath: 'temp/site-records/p/r/u.jpg' });
  assert.equal(plan.redirect, 'manual');
  assert.equal(plan.tlsVerify, true);
  assert.equal(bounded.checkResponse({ statusCode: 302, headers: { 'content-length': '10' }, plan }).code,
    'HTTP_STATUS_INVALID');
  assert.equal(bounded.checkResponse({ statusCode: 200, headers: { 'content-length': '0' }, plan }).code,
    'HTTP_LENGTH_INVALID');
  assert.equal(bounded.checkResponse({ statusCode: 200,
    headers: { 'content-length': '10', 'content-encoding': 'gzip' }, plan }).code,
  'HTTP_ENCODING_INVALID');
  assert.equal(bounded.acceptChunk({ state: { bytes: 0, chunks: [] },
    chunk: 'not-a-buffer', plan }).code, 'STREAM_INVALID_CHUNK');
  assert.equal(bounded.acceptChunk({ state: { bytes: cfg.maxFileBytes, chunks: [] },
    chunk: Buffer.alloc(1), plan }).code, 'BYTES_TOO_LARGE', '累计超限立即停止');
  assert.equal(bounded.finishRead({ state: { bytes: 2, chunks: [Buffer.from('ab')] },
    expectedLength: 3, cryptoImpl: crypto }).code, 'HTTP_LENGTH_MISMATCH');

  // 非法流 / 超长字节 / 大小不符：均不产生正式候选。
  for (const [label, override] of [
    ['非 Buffer', { bytes: 'not-a-buffer', factsAvailable: true, openid: 'openid-worker',
      contentType: 'image/jpeg', objectVersion: 'v1', contentHash: 'h1' }],
    ['超 20MiB', { bytes: Buffer.alloc(20 * 1024 * 1024 + 1), factsAvailable: true,
      openid: 'openid-worker', contentType: 'image/jpeg', objectVersion: 'v1', contentHash: 'h1' }]
  ]) {
    const env = setup(); const ids = await seed(env);
    env.boundaries.readTempOverride = override;
    const p = await prepareAndConfirm(env, ids, 'req-bad-stream-' + label);
    assert.equal(p.result.status, undefined, label);
    assert.match(p.result.code, /TEMP_READ_INVALID|TEMP_BYTES_TOO_LARGE|MEDIA_FACT_MISMATCH/, label);
    assert.equal(finalObjects(env).length, 0, label + ' 零正式候选');
  }
  // 检测 A 上传 A：readTemp 后把临时路径对象改成 B，正式候选仍是 A。
  {
    const env = setup(); const ids = await seed(env);
    const originalRead = env.boundaries.readTemp.bind(env.boundaries);
    env.boundaries.readTemp = async args => {
      const read = await originalRead(args);
      if (read && read.bytes) {
        env.storage.objects.set(args.cloudPath, { ...env.storage.objects.get(args.cloudPath),
          contentHash: 'changed-to-B', objectVersion: 'vB', finalBytes: Buffer.alloc(7, 0x42) });
      }
      return read;
    };
    const p = await prepareAndConfirm(env, ids, 'req-same-bytes');
    assert.equal(p.result.status, 'confirmed');
    const asset = mediaAsset(env);
    assert.equal(env.boundaries.writeFinalCalls.length, 1);
    assert.equal(env.boundaries.readTempCalls.length, 1);
    assert.equal(env.boundaries.detectCalls.length, 1);
    const finalPath = asset.finalCloudPath;
    assert.equal(env.storage.objects.get(finalPath).contentHash, env.boundaries.writeFinalCalls[0].digest,
      '正式候选摘要来自检测时同一份字节 A');
    assert.equal(env.storage.objects.get(finalPath).contentHash, asset.frozen.sha256);
    assert.equal(asset.readBack.sha256, asset.frozen.sha256);
    assert.notEqual(env.storage.objects.get(finalPath).contentHash,
      sha256(Buffer.alloc(7, 0x42)), '不得按可变临时路径重新 copy 出 B');
  }
  // 回读错内容不 confirmed。
  {
    const env = setup(); const ids = await seed(env);
    env.boundaries.readBackMismatchOnce = true;
    const p = await prepareAndConfirm(env, ids, 'req-readback-mismatch');
    assert.equal(p.result.code, 'MEDIA_READBACK_MISMATCH');
    assert.equal(mediaAsset(env).status, 'pending', '不得写成 confirmed');
    assert.equal(mediaAsset(env).finalization.state, 'frozen');
    assert.equal(finalObjects(env).length, 1, '孤立候选保留，不删除');
  }
  // 格式 / 60 秒门槛 / 检测失败 / close 未知（视频门槛必须用视频类型）。
  for (const [label, setupFault, expected, mediaType, declared] of [
    ['容器格式不在白名单', e => { e.detectFormatOverride = 'exe'; },
      'MEDIA_FORMAT_NOT_ALLOWED', 'video', {}],
    ['视频 60.1 秒超限', e => { e.detectDurationOverride = 60.1; },
      'DURATION_EXCEEDS_60S', 'video', { durationSeconds: 60 }],
    ['工具摘要不符', e => { e.detectVerdictOverride = { verdict: 'pass',
      toolSha256: 'wrong-tool', measured: { format: 'image', videoStreams: 0, durationSeconds: 0 },
      imageParamsVerified: true }; }, 'MEDIA_TOOL_MISMATCH', 'image', {}],
    ['检测未通过', e => { e.detectFailOnce = true; }, 'MEDIA_DETECTION_FAILED', 'image', {}],
    ['close 未知', e => { e.closeUnknownOnce = true; },
      'MEDIA_DETECTION_CLOSE_UNKNOWN', 'image', {}]
  ]) {
    const env = setup(); const ids = await seed(env);
    setupFault(env.boundaries);
    const p = await prepareAndConfirm(env, ids, 'req-detect-' + label,
      { type: mediaType, declared });
    assert.equal(p.result.code, expected, label);
    assert.equal(env.boundaries.writeFinalCalls.length, 0, label + ' 零正式写');
    assert.equal(finalObjects(env).length, 0, label + ' 零正式候选');
  }
  // 精确 60.0 秒边界放行（视频）。
  {
    const env = setup(); const ids = await seed(env);
    env.boundaries.detectDurationOverride = 60;
    const p = await prepareAndConfirm(env, ids, 'req-60-boundary',
      { type: 'video', declared: { durationSeconds: 60 } });
    assert.equal(p.result.status, 'confirmed');
    assert.equal(mediaAsset(env).frozen.detection.measured.durationSeconds, 60);
  }
});

test('§4 固化：同意图并发只写一次；响应丢失/落库失败/查询缺对象不再次写；失败与收尾分列', async () => {
  // 同一意图并发：只冻结一次、只写一次正式候选。
  {
    const env = setup(); const ids = await seed(env);
    env.setOpenid('openid-worker');
    const declared = declaredFor('image');
    const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-concurrent', declared,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    const stored = await env.storage.upload({ cloudPath: prepared.cloudPath,
      filePath: 'synthetic-concurrent', openid: 'openid-worker', declared });
    const body = { action: 'confirmSiteMediaUpload', projectId: ids.projectId,
      requestId: 'req-concurrent', uploadId: prepared.uploadId, fileID: stored.fileID,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' };
    const [a, b] = await Promise.all([env.siteMediaHandler(body), env.siteMediaHandler(body)]);
    assert.equal(a.status === 'confirmed' || b.status === 'confirmed', true,
      '有限事务边界交错下只有一个冻结者完成提交');
    const other = a.status === 'confirmed' ? b : a;
    assert.ok(['FINALIZATION_UNCONFIRMED', 'MEDIA_READBACK_MISSING',
      'MEDIA_READBACK_UNAVAILABLE'].includes(other.code) ||
      other.recovered === true || other.status === 'confirmed',
    '另一方只核对原尝试（查无对象不等于旧写未发生），不重复写：' + JSON.stringify(other));
    assert.equal(env.boundaries.writeFinalCalls.length, 1, '并发只写一次');
    assert.equal(finalObjects(env).length, 1, '只有一个正式候选');
    assert.equal(mediaAsset(env).finalization.state, 'confirmed');
    // 已完成结果只读恢复，仍不产生新写。
    const again = await env.siteMediaHandler(body);
    assert.equal(again.reused, true);
    assert.equal(again.readOnly, true);
    assert.equal(env.boundaries.writeFinalCalls.length, 1);
  }
  // 响应丢失（写入成功但回包超时）：只读核对原候选，不换路径、不覆盖、不重发。
  {
    const env = setup(); const ids = await seed(env);
    env.boundaries.dropWriteOnce = true;
    const p = await prepareAndConfirm(env, ids, 'req-write-lost');
    assert.equal(p.result.code, 'FINALIZATION_UNCONFIRMED');
    assert.equal(p.result.facts.primaryFailure, 'FINAL_WRITE_UNKNOWN');
    assert.equal(p.result.facts.cleanup, 'NOT_ATTEMPTED');
    assert.equal(mediaAsset(env).finalization.state, 'frozen');
    assert.equal(mediaAsset(env).writeAttempt.state, 'unknown');
    const before = env.boundaries.writeFinalCalls.length;
    const check = await env.siteMediaHandler({ action: 'getSiteMediaUploadResult',
      projectId: ids.projectId, requestId: 'req-write-lost', uploadId: p.prepared.uploadId });
    assert.equal(check.found, false);
    assert.equal(check.state, 'frozen');
    assert.equal(check.readOnly, true);
    assert.match(check.note, /查无结果不证明/);
    assert.equal(env.boundaries.writeFinalCalls.length, before, '只读核对不变成重复写入口');
    // 真实写入其实已发生后（模拟响应丢失而非写失败）：这里 drop 在此替身中抛错前未写，
    // 故确认仍保持未决；同一路径不被重建、不自动接管。
    const retry = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-write-lost', uploadId: p.prepared.uploadId,
      fileID: p.stored.fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(retry.code, 'MEDIA_READBACK_UNAVAILABLE',
      'R5-a：缺对象分类未取得平台证据，保守归回读不可用且保持未决');
    assert.equal(env.boundaries.writeFinalCalls.length, before,
      '结果未知只核对原尝试，不覆盖、不换路径、不盲目重发');
    assert.equal(finalObjects(env).length, 0, '查无对象不等于旧写已发生，不凭空认定成功');
    assert.equal(mediaAsset(env).finalization.state, 'frozen', '原 frozen 尝试原样保留');
  }
  // 写后落库失败：正式候选已写、落库事务失败 → 只读回读原候选后补落库，不重复写。
  {
    const env = setup(); const ids = await seed(env);
    const runTransaction = env.db.runTransaction.bind(env.db);
    let txCount = 0;
    let failAt = -1;
    env.db.runTransaction = async work => {
      txCount += 1;
      if (txCount === failAt) throw new Error('synthetic commit failure');
      return runTransaction(work);
    };
    env.setOpenid('openid-worker');
    const declared = declaredFor('image');
    const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-commit-fail', declared,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    const stored = await env.storage.upload({ cloudPath: prepared.cloudPath,
      filePath: 'synthetic-commit', openid: 'openid-worker', declared });
    const body = { action: 'confirmSiteMediaUpload', projectId: ids.projectId,
      requestId: 'req-commit-fail', uploadId: prepared.uploadId, fileID: stored.fileID,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' };
    // 冻结事务成功 → 正式候选已写一次 → 落库事务失败，响应规范化不回显内部错误。
    txCount = 0; failAt = 2;
    const failed = await env.siteMediaHandler(body);
    assert.equal(failed.code, 'SERVER_ERROR', '落库失败不回显内部错误');
    assert.equal(env.boundaries.writeFinalCalls.length, 1, '正式候选已写一次');
    assert.equal(finalObjects(env).length, 1, '孤立候选保留');
    txCount = 0; failAt = -1;
    const settled = await env.siteMediaHandler(body);
    assert.equal(settled.status, 'confirmed', '只读回读原候选后确认');
    assert.equal(env.boundaries.writeFinalCalls.length, 1, '不重复业务写');
    assert.equal(mediaAsset(env).readBack.verified, true);
  }
  // 查询缺对象：保持未决，不换路径、不覆盖、不按租约接管。
  {
    const env = setup(); const ids = await seed(env);
    env.boundaries.readBackMissingOnce = true;
    const p = await prepareAndConfirm(env, ids, 'req-missing-object');
    assert.equal(p.result.code, 'MEDIA_READBACK_MISSING', '缺对象与内容不符可区分');
    env.boundaries.readBackMissingOnce = true;
    const retry = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-missing-object', uploadId: p.prepared.uploadId,
      fileID: p.stored.fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(retry.code, 'MEDIA_READBACK_UNAVAILABLE',
      'R5-a：缺对象分类未取得平台证据，保守归回读不可用且保持未决');
    assert.equal(env.boundaries.writeFinalCalls.length, 1, '不再次写');
    assert.equal(mediaAsset(env).finalization.state, 'frozen');
  }
  // 未知 close 不提前清理：临时对象与事实都保留，失败与收尾分列。
  {
    const env = setup(); const ids = await seed(env);
    env.boundaries.closeUnknownOnce = true;
    const p = await prepareAndConfirm(env, ids, 'req-close-unknown');
    assert.equal(p.result.code, 'MEDIA_DETECTION_CLOSE_UNKNOWN');
    assert.equal(p.result.facts.primaryFailure, 'MEDIA_DETECTION_CLOSE_UNKNOWN');
    assert.equal(p.result.facts.closeUnknown, true);
    assert.equal(p.result.facts.cleanup, 'NOT_ATTEMPTED_CLOSE_UNKNOWN');
    assert.equal(env.storage.objects.has(p.prepared.cloudPath), true, '临时输入不提前清理');
    assert.equal(env.boundaries.writeFinalCalls.length, 0);
    assert.equal(mediaAsset(env).finalization, null, '不伪造成功');
  }
});

test('§4 发布：事务内回执恢复、事务回调零外部 I/O、异负载/停写/失权拒绝无半成品', async () => {
  // 事务内重查回执 + 事务回调零外部 I/O（所有 storage 读取都在事务外）。
  {
    const env = setup(); const ids = await seed(env);
    installSiteProof([ids.projectId]);
    const p = await prepareAndConfirm(env, ids, 'req-publish-io', { type: 'video' });
    const assets = [{ uploadId: p.prepared.uploadId, fileID: p.stored.fileID, declared: p.declared }];
    const before = { readTemp: env.boundaries.readTempCalls.length,
      write: env.boundaries.writeFinalCalls.length,
      readBack: env.boundaries.readBackCalls.length };
    const runTransaction = env.db.runTransaction.bind(env.db);
    let callbacks = 0;
    env.db.runTransaction = async work => {
      callbacks += 1;
      return runTransaction(async tx => {
        const atEntry = { readTemp: env.boundaries.readTempCalls.length,
          write: env.boundaries.writeFinalCalls.length,
          readBack: env.boundaries.readBackCalls.length };
        const result = await work(tx);
        assert.equal(env.boundaries.readTempCalls.length, atEntry.readTemp, '事务回调零外部 I/O');
        assert.equal(env.boundaries.writeFinalCalls.length, atEntry.write, '事务回调零外部 I/O');
        assert.equal(env.boundaries.readBackCalls.length, atEntry.readBack, '事务回调零外部 I/O');
        return result;
      });
    };
    const published = await directPublish(env, ids, 'openid-worker', 'req-publish-io', assets);
    assert.ok(published.recordId);
    assert.ok(callbacks >= 1 && callbacks <= 2,
      '事务次数有界（身份/发布），所有外部 I/O 均在事务回调之外');
    assert.equal(env.db.data.projects[ids.projectId].siteRecordEpoch, 1);
    const record = Object.values(env.db.data.site_records)[0];
    assert.equal(record.media[0].fileID, mediaAsset(env).finalFileID,
      '记录只绑定正式候选对象');
    assert.equal(record.media[0].contentSha256, mediaAsset(env).frozen.sha256);
    assert.ok(record.media[0].fileID.startsWith('cloud://'), '记录保存正式对象坐标');
    assert.ok(!JSON.stringify((await env.call('openid-manager', 'listSiteRecords',
      { projectId: ids.projectId }))).includes('cloud://'), '列表不暴露私有 fileID');
    // 同号同负载再次发布：事务内回执只读恢复，不新增记录/回执/epoch。
    const again = await directPublish(env, ids, 'openid-worker', 'req-publish-io', assets);
    assert.equal(again.recovered, true);
    assert.equal(again.readOnly, true);
    assert.equal(Object.values(env.db.data.site_records).length, 1);
    assert.equal(Object.values(env.db.data.site_record_receipts).length, 1);
    assert.equal(env.db.data.projects[ids.projectId].siteRecordEpoch, 1, '只读恢复零写');
    // 异负载拒绝且无半成品：canonicalPayload 绑定 uploadId/fileID，换坐标即不同负载。
    const different = assets.map(item => ({ ...item, fileID: item.fileID + '.other' }));
    await assert.rejects(directPublish(env, ids, 'openid-worker', 'req-publish-io', different),
      error => error && error.code === 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD');
    assert.equal(Object.values(env.db.data.site_records).length, 1);
  }
  // 停写/失权/版本不符：拒绝且无半成品。
  for (const [label, mutate, expected] of [
    ['项目停写', (env, ids) => {
      env.db.data.projects[ids.projectId].siteRecordWriteMode = 'maintenance';
    }, 'SITE_RECORD_NOT_WRITABLE'],
    ['安排维护', (env, ids) => {
      env.db.data.projects[ids.projectId].scheduleWriteMode = 'maintenance';
    }, 'SITE_RECORD_NOT_WRITABLE'],
    ['安排版本不符', (env, ids) => { env.db.data.schedules[ids.scheduleId].version = 2; },
      'VERSION_MISMATCH'],
    ['成员移出', (env, ids) => {
      env.db.data.project_members[memberRow(env, ids.workerUserId)].status = 'left';
    }, 'NO_ACCESS']
  ]) {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const p = await prepareAndConfirm(env, ids, 'req-publish-block-' + label, { type: 'video' });
    const assets = [{ uploadId: p.prepared.uploadId, fileID: p.stored.fileID, declared: p.declared }];
    mutate(env, ids);
    await assert.rejects(directPublish(env, ids, 'openid-worker',
      'req-publish-block-' + label, assets),
    error => error && error.code === expected, label);
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0, label + ' 零记录');
    assert.equal(Object.values(env.db.data.site_record_receipts || {}).length, 0, label + ' 零回执');
    assert.equal(mediaAsset(env).recordId, null, label + ' 资产未绑定');
    assert.equal(finalObjects(env).length, 1, label + ' 孤立候选保留不删除');
  }
  // epoch 字段缺失：不自动迁移/置 ready，明确拒绝。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const p = await prepareAndConfirm(env, ids, 'req-no-epoch', { type: 'video' });
    const assets = [{ uploadId: p.prepared.uploadId, fileID: p.stored.fileID, declared: p.declared }];
    delete env.db.data.projects[ids.projectId].siteRecordEpoch;
    await assert.rejects(directPublish(env, ids, 'openid-worker', 'req-no-epoch', assets),
      error => error && error.code === 'SITE_RECORD_NOT_READY');
    assert.equal(env.db.data.projects[ids.projectId].siteRecordWriteMode, 'ready',
      '不自动改写 ready 状态');
  }
});

test('§4 页面：确认响应丢失跨页按原意图核对、不重传；身份/项目变化不串；成功可开第二笔', async () => {
  // 确认响应丢失（服务端已成功）：只读核对原意图后复用，不重传、不重复写、正常完成。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'image', 3);
    const originalCall = global.wx.cloud.callFunction;
    let dropped = false;
    global.wx.cloud.callFunction = async args => {
      const out = await originalCall(args);
      if (args.name === 'siteMedia' && args.data.action === 'confirmSiteMediaUpload' && !dropped) {
        dropped = true;
        throw Object.assign(new Error('synthetic confirm timeout'), { code: 'TIMEOUT' });
      }
      return out;
    };
    await page.submit(); await wait(150);
    global.wx.cloud.callFunction = originalCall;
    assert.equal(dropped, true);
    assert.equal(page.completed, true, '只读核对确认已成功后正常完成');
    assert.equal(env.storage.uploadCalls.length, 3, '不重传已完成文件');
    assert.equal(env.boundaries.writeFinalCalls.length, 3, '零重复正式写');
    const checks = env.calls.filter(row => row.name === 'siteMedia' &&
      row.data.action === 'getSiteMediaUploadResult');
    assert.equal(checks.length, 1, '响应丢失只发起一次只读核对');
    assert.equal(Object.values(env.db.data.site_records).length, 1);
    assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published');
  }
  // 跨页按原意图核对：磁盘保留 uploading 意图但服务端已确认，重建页只读核对后复用，不重传。
  {
    const env = setup(); const ids = await seed(env);
    const p = await prepareAndConfirm(env, ids, 'req-cross-page-intent');
    const asset = mediaAsset(env);
    const draftMod = require('../miniprogram/utils/site-record-draft');
    const paths = [0, 1, 2].map(i => `wxfile://synthetic-cross-${i}`);
    for (const filePath of paths) env.fileIndex.set(filePath, { declared: declaredFor('image') });
    const record = {
      schema: draftMod.SCHEMA, envId: TARGET_ENV, userId: ids.workerUserId,
      projectId: ids.projectId, requestId: 'req-cross-page-intent',
      scheduleId: ids.scheduleId, scheduleVersion: 1,
      location: '厨房', note: '跨页恢复验证',
      media: [0, 1, 2].map(i => ({ id: 'm' + i, mediaType: 'image', source: 'camera',
        path: paths[i], capturedAt: `${TODAY} 09:30:00`,
        declared: declaredFor('image') })),
      uploads: [{ mediaId: 'm0', uploadId: p.prepared.uploadId,
        cloudPath: p.prepared.cloudPath, fileID: p.stored.fileID,
        declared: p.declared, status: 'uploaded' }],
      state: 'failed', createdAt: NOW.toISOString(), updatedAt: NOW.toISOString()
    };
    assert.equal(draftMod.save(record).state, 'failed');
    const uploadsBefore = env.storage.uploadCalls.length;
    const writesBefore = env.boundaries.writeFinalCalls.length;
    const page = await readyRecordPage(env, ids);
    assert.equal(page.data.uploads.length, 1, '跨页展示原上传意图');
    await page.submit(); await wait(180);
    assert.equal(page.completed, true, '按原意图只读核对后正常完成');
    assert.equal(mediaAsset(env).finalization.state, 'confirmed');
    assert.equal(env.boundaries.writeFinalCalls.length, writesBefore + 2,
      '第一件不重复固化，只处理剩余 2 件');
    assert.equal(env.storage.uploadCalls.length, uploadsBefore + 2, '第一件不重传');
    const checks = env.calls.filter(row => row.name === 'siteMedia' &&
      row.data.action === 'getSiteMediaUploadResult');
    assert.equal(checks.length, 1, '按原 uploadId 只读核对一次');
    assert.equal(checks[0].data.uploadId, p.prepared.uploadId);
    assert.equal(Object.values(env.db.data.site_records).length, 1);
  }
  // 成功终态后可开第二笔（换编号），迟到失败不降级。
  {
    const env = setup(); const ids = await seed(env);
    const first = await readyRecordPage(env, ids);
    await fillAndCapture(first, 'image', 3);
    await first.submit(); await wait(150);
    assert.equal(first.completed, true);
    const firstId = JSON.parse(env.drafts.get(DRAFT_KEY)).requestId;
    const second = await readyRecordPage(env, ids);
    assert.equal(second.data.draftLocked, false);
    assert.notEqual(second.requestId, firstId, '下一笔换编号');
    await fillAndCapture(second, 'image', 3);
    await second.submit(); await wait(150);
    assert.equal(second.completed, true);
    assert.equal(Object.values(env.db.data.site_records).length, 2);
    assert.equal(Object.values(env.db.data.site_record_receipts).length, 2);
    assert.equal(env.db.data.projects[ids.projectId].siteRecordEpoch, 2);
  }
  // 身份/项目变化不串记录：他人槽位不覆盖、不展示。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'image', 3);
    env.setOpenid('openid-manager');
    await page.submit(); await wait(120);
    assert.equal(page.completed, false);
    assert.equal(Object.values(env.db.data.media_assets || {}).every(
      item => item.ownerOpenid === 'openid-worker'), true, '不产生跨账号资产');
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  }
});

test('§4 查看：已发布正式对象可取、未发布候选不可取、非成员/跨项目拒绝、失权清空、不伪造期限', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const p = await prepareAndConfirm(env, ids, 'req-view-access', { type: 'video' });
  const asset = mediaAsset(env);
  // 未发布候选：成员不能换取任何链接。
  const candidateId = asset._id;
  await assert.rejects(env.call('openid-manager', 'getSiteRecordMediaAccess',
    { projectId: ids.projectId, recordId: 'sr_none', mediaId: candidateId }),
  error => error && error.code === 'NO_ACCESS');
  assert.equal(env.storage.tempCalls.length, 0, '未发布候选零链接');
  // 发布后：同项目成员可取正式对象；链接来自 final 路径而非 temp 路径。
  const published = await directPublish(env, ids, 'openid-worker', 'req-view-access',
    [{ uploadId: p.prepared.uploadId, fileID: p.stored.fileID, declared: p.declared }]);
  env.setOpenid('openid-manager');
  const access = await env.call('openid-manager', 'getSiteRecordMediaAccess',
    { projectId: ids.projectId, recordId: published.recordId, mediaId: candidateId });
  assert.equal(access.expiresAtVerified, false);
  assert.equal(access.expiresAt, null, '不伪造具体到期时间');
  assert.equal(access.requestedMaxAgeSeconds, 600);
  assert.ok(access.url.startsWith('https://synthetic-private.local/'));
  assert.equal(env.storage.tempCalls.length, 1);
  assert.ok(env.storage.tempCalls[0].fileID.includes('/final/site-records/'),
    '只从已发布的正式候选换链');
  assert.ok(!JSON.stringify(access).includes('cloud://'), '不回显私有 fileID');
  // 非成员 / 跨项目 / 移出成员均拒绝。
  await assert.rejects(env.call('openid-stranger', 'getSiteRecordMediaAccess',
    { projectId: ids.projectId, recordId: published.recordId, mediaId: candidateId }),
  error => error && error.code === 'NO_ACCESS');
  await assert.rejects(env.call('openid-manager', 'getSiteRecordMediaAccess',
    { projectId: 'p_other_synthetic', recordId: published.recordId, mediaId: candidateId }),
  error => error && error.code === 'NO_ACCESS');
  env.db.data.project_members[memberRow(env, ids.managerUserId)].status = 'left';
  await assert.rejects(env.call('openid-manager', 'getSiteRecordMediaAccess',
    { projectId: ids.projectId, recordId: published.recordId, mediaId: candidateId }),
  error => error && error.code === 'NO_ACCESS');
  assert.equal(env.storage.tempCalls.length, 1, '失权后不再签发');
  // 页面失权清空：展示、权限、链接全部撤销。
  const page = loadPage('project/project.js');
  page.onLoad({ id: ids.projectId, mode: 'site' }); page.onShow(); await wait();
  await page.loadMedia({ currentTarget: { dataset: { record: published.recordId } } });
  await wait(40);
  assert.equal(page.data.siteRecordsEnabled, false);
  assert.equal(page.data.siteRecords.length, 0);
  assert.equal(page.data.project, null);
  assert.equal(page.data.recordMediaNotice, '', '链接展示撤销');
});

// ============ 13. R1–R6 集中返修：真实导出组合 / 边界 / 恢复后发布 / 页面终态 ============
// 只替换外部 SDK、HTTPS、fs、进程与 DB 边界；被测策略、真实导出入口与页面/客户端链路不重写。

const { EventEmitter: R16Emitter } = require('node:events');
const realSiteEntry = require('../cloudfunctions/siteMedia/index.js');
const realSiteConfig = require('../cloudfunctions/siteMedia/config.js');
const realBounded = require('../cloudfunctions/siteMedia/bounded-read.js');
const RealAppError = realSiteEntry.AppError;
const realCheck = realSiteEntry.check;
let realCounter = 0;

function cloudPathFrom(fileID) {
  const rest = String(fileID).slice('cloud://'.length);
  const slash = rest.indexOf('/');
  return slash > 0 ? rest.slice(slash + 1) : '';
}
// 真实边界工厂 + 合成外部 SDK/HTTPS/检测/计时器；memory 对象与 DB 仍来自 setup 夹具。
function makeRealRuntime(env, options = {}) {
  const objects = env.storage.objects;
  const ledger = { url: 0, upload: 0, detect: 0, https: 0, destroys: 0, chunks: 0 };
  const bytesOf = cloudPath => {
    const object = objects.get(cloudPath);
    if (!object) return null;
    return object.finalBytes || Buffer.alloc(object.bytes, 0x41);
  };
  const cloud = {
    getTempFileURL: async ({ fileList }) => {
      ledger.url += 1;
      return { fileList: [{ status: 0,
        tempFileURL: 'https://synthetic-private.local/' + cloudPathFrom(fileList[0].fileID) }] };
    },
    uploadFile: async ({ cloudPath, fileContent }) => {
      ledger.upload += 1;
      objects.set(cloudPath, { finalBytes: Buffer.from(fileContent),
        contentType: 'image/jpeg', bytes: fileContent.length });
      return { fileID: `cloud://${TARGET_ENV}.${SYNTHETIC_BUCKET}/${cloudPath}` };
    }
  };
  const https = { get(url) {
    ledger.https += 1;
    const req = new R16Emitter();
    req.setTimeout = () => req;
    req.destroy = () => { ledger.destroys += 1; };
    const cloudPath = new URL(url).pathname.slice(1);
    const bytes = bytesOf(cloudPath);
    req.__emit = response => {
      const behavior = options.readBehavior || 'normal';
      if (behavior === 'normal') { response.emit('data', bytes || Buffer.alloc(1)); response.emit('end'); }
      else if (behavior === 'aborted') response.emit('aborted');
      else if (behavior === 'premature-close') response.emit('close');
      else if (behavior === 'idle' || behavior === 'slow') { /* 等计时器触发 */ }
    };
    queueMicrotask(() => {
      const res = new R16Emitter();
      res.statusCode = 200;
      res.headers = { 'content-length': String(bytes ? bytes.length : 1) };
      res.destroy = () => { ledger.destroys += 1; };
      req.__callback(res);
      req.__emit(res);
    });
    return req;
  } };
  // createCloudBoundaries 用 https.get(url, options, callback)；这里用闭包保存 callback。
  const originalGet = https.get;
  https.get = (url, opts, cb) => { const req = originalGet(url, opts, cb); req.__callback = cb; return req; };
  const timers = {
    list: [],
    setTimeout(fn, ms) { this.list.push({ fn, ms, cleared: false }); return this.list.length; },
    clearTimeout(id) { if (this.list[id - 1]) this.list[id - 1].cleared = true; },
    fire(index) { const row = this.list[index]; if (row && !row.cleared) row.fn(); }
  };
  const boundaries = realBounded.createCloudBoundaries({ cloud, https,
    config: env.mediaConfig, cryptoImpl: crypto, timers,
    detectProbe: async ({ mediaType }) => {
      ledger.detect += 1;
      // 参数摘要按本次媒体类型对应参数计算，测量形状也分类型；不拿视频摘要/形状给图片背书。
      const args = mediaType === 'image'
        ? env.mediaConfig.imageProbeArgs : env.mediaConfig.probeArgs;
      return { verdict: 'pass', cleanup: 'CONFIRMED',
        toolSha256: env.mediaConfig.probeBinarySha256,
        argsSha256: sha256(Buffer.from(args.join(' '))),
        measured: mediaType === 'image'
          ? { mediaType: 'image', format: env.mediaConfig.imageFormatName,
            codecName: env.mediaConfig.imageCodecName, width: 1920, height: 1080, pixels: 1920 * 1080 }
          : { format: env.mediaConfig.allowedFormatNames[0], videoStreams: 1, durationSeconds: 15 } };
    } });
  const main = realSiteEntry.createMain(() => ({
    db: env.db, boundaries,
    getWXContext: () => ({ APPID, OPENID: options.openid || 'openid-worker', ENV: TARGET_ENV }),
    now: () => NOW, nextId: prefix => `${prefix}_real_${++realCounter}`,
    setField: sdkSetField, AppError: RealAppError, check: realCheck
  }), () => env.mediaConfig);
  return { main, boundaries, ledger, timers, cloud, https };
}
async function realPrepareAndConfirm(env, ids, requestId, options = {}) {
  env.setOpenid('openid-worker');
  const declared = declaredFor('video', { durationSeconds: 15 });
  const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
    projectId: ids.projectId, requestId, declared,
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  await env.storage.upload({ cloudPath: prepared.cloudPath,
    filePath: 'synthetic-' + requestId, openid: 'openid-worker', declared });
  const runtime = makeRealRuntime(env, options);
  const result = await runtime.main({ action: 'confirmSiteMediaUpload',
    projectId: ids.projectId, requestId, uploadId: prepared.uploadId,
    fileID: `cloud://${TARGET_ENV}.${SYNTHETIC_BUCKET}/${prepared.cloudPath}`,
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  return { prepared, declared, result, runtime };
}

test('R1 真实导出入口组合：不再是未实现占位，SDK/DB set/边界/受审检测进入同一执行链', async () => {
  // ① 证据脚本第一例：即便注入全部合成已验证配置，真实 main 也不再无条件返回未实现码，
  //    而是尝试装配真实组合（本机无 SDK → 固定分类 SDK_UNAVAILABLE、零远端读写）。
  const entryPath = require.resolve('../cloudfunctions/siteMedia/index.js');
  const localRequire = require('node:module').createRequire(entryPath);
  const exported = {};
  const allGates = { ...realSiteConfig, enabled: true, envId: TARGET_ENV,
    bucket: SYNTHETIC_BUCKET, probeBinarySha256: 'synthetic-tool-digest-not-real',
    probeBinaryExpectedSize: 140345192,
    platform: { ...realSiteConfig.platform, rulesVerified: true,
      tempUrlHostVerified: true, imageParamsVerified: true,
      tempUrlHostAllowlist: ['synthetic-private.local'] } };
  vm.runInNewContext(fs.readFileSync(entryPath, 'utf8'), { exports: exported,
    require: name => name === './config' ? allGates : localRequire(name) });
  const out = await exported.main({ action: 'getSiteMediaUploadResult' });
  assert.notEqual(out.code, 'MEDIA_PLATFORM_NOT_VERIFIED', '真实入口不得再是未实现占位');
  assert.equal(out.code, 'SDK_UNAVAILABLE');
  assert.ok(!out.message.includes('synthetic-private.local'));
  assert.deepEqual(Object.keys(out.facts).sort(),
    [...require('../cloudfunctions/siteMedia/policy').FACT_KEYS].sort());
  // ② 真实边界工厂 + 真实导出入口正例：不依赖九项能力、不依赖 headObject 物理事实。
  const env = setup(); const ids = await seed(env);
  const p = await realPrepareAndConfirm(env, ids, 'req-r1-real-combination');
  assert.equal(p.result.status, 'confirmed', JSON.stringify(p.result));
  assert.equal(p.runtime.ledger.detect, 1);
  assert.equal(p.runtime.ledger.upload, 1);
  assert.equal(p.runtime.ledger.https >= 2, true, '临时读取 + 正式回读');
  assert.equal(p.result.facts.attempted, null, '未观察事实不补造');
  const asset = mediaAsset(env);
  assert.equal(asset.finalization.state, 'confirmed');
  assert.equal(asset.objectFacts.fingerprint.length > 0, true);
  assert.equal(asset.frozen.bytes, undefined, 'R4：数据库只存元数据');
  assert.equal(env.db.data.media_finalization_attempts, undefined, 'R4：无额外集合');
  // 真实组合产物可正常发布（不只断言 confirmed）。
  installSiteProof([ids.projectId]);
  const published = await directPublish(env, ids, 'openid-worker', 'req-r1-real-combination',
    [{ uploadId: p.prepared.uploadId, fileID: asset.fileID, declared: p.declared }]);
  assert.ok(published.recordId, '真实组合链路必须可发布');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
});

test('R2 单份可信上下文、全局缺证前置、精确坐标/URL、固定错误出口与期限分列', async () => {
  // ① 缺 ENV / 错 ENV 上下文：单份快照消费，零远端查询。
  {
    const env = setup(); const ids = await seed(env);
    let wxCalls = 0;
    const main = realSiteEntry.createMain(() => {
      wxCalls += 1;
      return { db: env.db, boundaries: env.boundaries,
        getWXContext: () => ({ APPID, OPENID: 'openid-worker', ENV: 'synthetic-other-environment' }),
        now: () => NOW, nextId: prefix => prefix + '_ctx', setField: sdkSetField,
        AppError: RealAppError, check: realCheck };
    }, () => env.mediaConfig);
    const out = await main({ action: 'getSiteMediaUploadResult', projectId: ids.projectId,
      requestId: 'x', uploadId: 'mu_none' });
    assert.equal(out.code, 'IDENTITY_ENV_MISMATCH');
    assert.equal(wxCalls, 1, '运行时只装配一次');
    assert.equal(env.boundaries.readTempCalls.length, 0, '零远端读取');
  }
  // ② 全局缺证（规则/主机）先于任何 DB 查询拒绝。
  {
    const env = setup(); const ids = await seed(env);
    const gateMissing = { ...env.mediaConfig,
      platform: { ...env.mediaConfig.platform, rulesVerified: false } };
    let reads = 0;
    const observingDb = { runTransaction: env.db.runTransaction.bind(env.db),
      collection: name => { reads += 1; return env.db.collection(name); } };
    const main = realSiteEntry.createMain(() => ({ db: observingDb, boundaries: env.boundaries,
      getWXContext: () => ({ APPID, OPENID: 'openid-worker', ENV: TARGET_ENV }),
      now: () => NOW, nextId: p => p + '_gate', setField: sdkSetField,
      AppError: RealAppError, check: realCheck }), () => gateMissing);
    const out = await main({ action: 'getSiteMediaUploadResult', projectId: ids.projectId });
    assert.equal(out.code, 'MEDIA_PLATFORM_NOT_VERIFIED');
    assert.equal(reads, 0, '已知全局阻断不得为判断而先访问数据库');
  }
  // ③ 错桶 fileID 与错 URL：完整处理器拒绝，URL 精确绑定不接受前后缀绕过。
  {
    const env = setup(); const ids = await seed(env);
    env.setOpenid('openid-worker');
    const declared = declaredFor('video');
    const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-r2-bucket', declared,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    await env.storage.upload({ cloudPath: prepared.cloudPath, filePath: 'synthetic-bucket',
      openid: 'openid-worker', declared });
    const bad = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-r2-bucket', uploadId: prepared.uploadId,
      fileID: `cloud://${TARGET_ENV}.other-bucket/${prepared.cloudPath}`,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(bad.code, 'MEDIA_FILE_BUCKET_MISMATCH');
    assert.equal(env.boundaries.writeFinalCalls.length, 0, '错桶零正式写');
    assert.equal(realBounded.buildReadPlan({ url: 'https://synthetic-private.local/other/' +
      prepared.cloudPath + '.other', config: env.mediaConfig, cloudPath: prepared.cloudPath }), null,
    'URL 必须与对象路径精确相等');
    assert.equal(realBounded.buildReadPlan({ url: 'https://synthetic-private.local/' +
      prepared.cloudPath, config: env.mediaConfig, cloudPath: prepared.cloudPath }).path,
    '/' + prepared.cloudPath);
  }
  // ④ 错误出口固定分类：外部异常正文（私有地址哨兵）不得回显。
  {
    const env = setup(); const ids = await seed(env);
    env.setOpenid('openid-worker');
    const declared = declaredFor('video');
    const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-r2-no-temp', declared,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    await env.storage.upload({ cloudPath: prepared.cloudPath,
      filePath: 'synthetic-r2', openid: 'openid-worker', declared });
    env.boundaries.readTemp = async () => {
      throw Object.assign(new Error('synthetic-private-url-and-path-sentinel'),
        { code: 'SYNTHETIC_TRANSPORT_ERROR' });
    };
    const out = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-r2-no-temp', uploadId: prepared.uploadId,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(out.code, 'SERVER_ERROR');
    assert.ok(!JSON.stringify(out).includes('synthetic-private-url-and-path-sentinel'));
    assert.equal(out.facts.primaryFailure, null);
  }
  // ⑤ 请求期限与平台实际返回分列，未知为 null。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const assets = await directUpload(env, ids, 'openid-worker', 'req-r2-expiry',
      { type: 'video', count: 1 });
    const published = await directPublish(env, ids, 'openid-worker', 'req-r2-expiry', assets);
    const access = await env.call('openid-manager', 'getSiteRecordMediaAccess',
      { projectId: ids.projectId, recordId: published.recordId, mediaId: assets[0].uploadId });
    assert.equal(access.requestedMaxAgeSeconds, 600);
    assert.equal(access.platformMaxAgeSeconds, null, 'SDK 返回的是请求参数，不是平台核实期限');
    assert.equal(access.expiresAt, null);
    assert.equal(access.expiresAtVerified, false);
  }
});

test('R3 真实默认读取函数 + 底层 HTTPS/计时替身：总限、空闲、提前终止、结算保护', async () => {
  const base = { cloudPath: 'temp/site-records/p/r/u.jpg', bytes: Buffer.alloc(2048, 0x41) };
  const runRead = async (behavior, fireIndex) => {
    const env = setup();
    const objects = new Map([[base.cloudPath, { bytes: base.bytes.length,
      finalBytes: base.bytes }]]);
    const ledger = { destroys: 0, conversions: 0 };
    const cloud = { getTempFileURL: async ({ fileList }) => ({ fileList: [{ status: 0,
      tempFileURL: 'https://synthetic-private.local/' + cloudPathFrom(fileList[0].fileID) }] }),
    uploadFile: async () => ({ fileID: 'unused' }) };
    const timers = { list: [], setTimeout(fn, ms) { this.list.push({ fn, ms, cleared: false }); return this.list.length; },
      clearTimeout(id) { if (this.list[id - 1]) this.list[id - 1].cleared = true; },
      fire(i) { const row = this.list[i]; if (row && !row.cleared) row.fn(); } };
    let lastRes = null;
    const https = { get(url, opts, cb) {
      const req = new R16Emitter();
      req.setTimeout = () => req;
      req.destroy = () => { ledger.destroys += 1; };
      queueMicrotask(() => {
        const res = new R16Emitter();
        res.statusCode = 200;
        res.headers = { 'content-length': String(base.bytes.length) };
        res.destroy = () => { ledger.destroys += 1; };
        lastRes = res;
        cb(res);
        if (behavior === 'normal') { res.emit('data', base.bytes); res.emit('end'); }
        else if (behavior === 'aborted') res.emit('aborted');
        else if (behavior === 'premature-close') res.emit('close');
        else if (behavior === 'too-large') res.emit('data', Buffer.alloc(20 * 1024 * 1024 + 1));
      });
      return req;
    } };
    const boundaries = realBounded.createCloudBoundaries({ cloud, https,
      config: env.mediaConfig, cryptoImpl: crypto, timers,
      detectProbe: async () => ({ verdict: 'pass' }) });
    const raw = boundaries.readTemp({ fileID: `cloud://${TARGET_ENV}.${SYNTHETIC_BUCKET}/` +
      base.cloudPath, cloudPath: base.cloudPath });
    const promise = raw.then(value => ({ ok: true, value }), error => ({ ok: false, error }));
    for (let i = 0; i < 4 && !lastRes; i++) await wait(1);
    if (fireIndex !== undefined) timers.fire(fireIndex);
    return { promise, ledger, timers, lastRes, env, objects };
  };
  // 合法对照：独立总 deadline 与空闲计时器都已注册，结算后清理。
  {
    const r = await runRead('normal');
    const settled = await r.promise;
    assert.equal(settled.ok, true, JSON.stringify(settled.error && settled.error.code));
    const read = settled.value;
    assert.equal(read.length, base.bytes.length);
    assert.equal(read.sha256, sha256(base.bytes));
    assert.ok(r.timers.list.length >= 2, '总 deadline + 空闲计时器（data 后重置）');
    assert.ok(r.timers.list.every(row => row.cleared), '结算后计时器收尾');
  }
  // 持续慢流跨总限：触发第一个（总 deadline）计时器。
  {
    const r = await runRead('slow', 0);
    const settled = await r.promise;
    assert.equal(settled.ok, false);
    assert.equal(settled.error.code, 'TOTAL_TIMEOUT');
    assert.ok(r.ledger.destroys >= 1, '有界终止实际发生');
    assert.ok(r.timers.list.every(row => row.cleared), '终止后计时器清理');
  }
  // 无数据空闲：触发空闲计时器。
  {
    const r = await runRead('idle', 1);
    const settled = await r.promise;
    assert.equal(settled.ok, false);
    assert.equal(settled.error.code, 'IDLE_TIMEOUT');
    assert.ok(r.ledger.destroys >= 1);
  }
  // 提前终止：aborted / 未 end 就 close / 超限。
  for (const [behavior, code] of [['aborted', 'STREAM_ABORTED'],
    ['premature-close', 'STREAM_PREMATURE_CLOSE'], ['too-large', 'BYTES_TOO_LARGE']]) {
    const r = await runRead(behavior);
    const settled = await r.promise;
    assert.equal(settled.ok, false, behavior);
    assert.equal(settled.error.code, code, behavior);
    assert.ok(r.ledger.destroys >= 1, behavior + ' 实际终止');
  }
  // 结算后迟到 data/error 不改变已冻结结果，也不再累计。
  {
    const r = await runRead('normal');
    const settled = await r.promise;
    assert.equal(settled.ok, true);
    const read = settled.value;
    const frozen = JSON.stringify({ length: read.length, sha256: read.sha256 });
    const late = Buffer.from('late');
    late.toString = () => 'late';
    assert.doesNotThrow(() => r.lastRes.emit('data', late));
    assert.doesNotThrow(() => r.lastRes.emit('error', new Error('late')));
    assert.equal(JSON.stringify({ length: read.length, sha256: read.sha256 }), frozen);
  }
});

test('R4 数据库只存冻结元数据：无 Buffer/内容数组，文档大小不随媒体字节线性增长', async () => {
  const sizes = [];
  for (const bytes of [2048, 4096, 8192]) {
    const env = setup(); const ids = await seed(env);
    env.setOpenid('openid-worker');
    const declared = declaredFor('video', { bytes, durationSeconds: 15 });
    const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-r4-' + bytes, declared,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    await env.storage.upload({ cloudPath: prepared.cloudPath, filePath: 'synthetic-r4',
      openid: 'openid-worker', declared });
    const result = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-r4-' + bytes, uploadId: prepared.uploadId,
      fileID: `cloud://${TARGET_ENV}.${SYNTHETIC_BUCKET}/${prepared.cloudPath}`,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(result.status, 'confirmed');
    const asset = mediaAsset(env);
    const raw = JSON.stringify(asset);
    assert.equal(asset.frozen.bytes, undefined);
    assert.equal(Array.isArray(asset.frozen), false);
    assert.ok(!raw.includes('"data":['), '不得出现 Buffer 编码数组');
    assert.equal(asset.frozen.length, bytes);
    assert.equal(asset.frozen.sha256, sha256(Buffer.alloc(bytes, 0x41)));
    assert.equal(env.db.data.media_finalization_attempts, undefined, '唯一抢占只用 media_assets 状态');
    sizes.push(raw.length);
  }
  assert.ok(Math.max(...sizes) - Math.min(...sizes) < 40,
    '文档大小不随媒体字节线性增长：' + sizes.join(','));
});

test('R5 落库失败后只读核对补齐完整事实，随后可正常发布（不只断言 confirmed）', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  env.setOpenid('openid-worker');
  const declared = declaredFor('video');
  const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
    projectId: ids.projectId, requestId: 'req-r5-publish', declared,
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  const stored = await env.storage.upload({ cloudPath: prepared.cloudPath,
    filePath: 'synthetic-r5', openid: 'openid-worker', declared });
  const body = { action: 'confirmSiteMediaUpload', projectId: ids.projectId,
    requestId: 'req-r5-publish', uploadId: prepared.uploadId, fileID: stored.fileID,
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' };
  const runTransaction = env.db.runTransaction.bind(env.db);
  let n = 0;
  env.db.runTransaction = async work => {
    if (++n === 2) throw new Error('synthetic commit failure'); // 冻结后、落库前
    return runTransaction(work);
  };
  const failed = await env.siteMediaHandler(body);
  assert.equal(failed.code, 'SERVER_ERROR');
  env.db.runTransaction = runTransaction;
  assert.equal(env.boundaries.writeFinalCalls.length, 1, '正式候选只写一次');
  assert.equal(finalObjects(env).length, 1);
  const beforeWrite = env.boundaries.writeFinalCalls.length;
  // 页面使用的只读结果入口：回读原对象 + 原子补齐完整落库事实（如实标记 dbPatched）。
  const check = await env.siteMediaHandler({ action: 'getSiteMediaUploadResult',
    projectId: ids.projectId, requestId: 'req-r5-publish', uploadId: prepared.uploadId });
  assert.equal(check.found, true, JSON.stringify(check));
  assert.equal(check.state, 'confirmed');
  assert.equal(check.objectRead, true, '对象只读取证');
  assert.equal(check.dbPatched, true, '数据库补写如实标明，不声称绝无 DB 写');
  assert.equal(check.readOnly, true, '无新对象写、无业务发布');
  assert.equal(env.boundaries.writeFinalCalls.length, beforeWrite, '不重新写对象');
  const asset = mediaAsset(env);
  assert.equal(asset.status, 'confirmed');
  assert.equal(asset.finalization.state, 'confirmed');
  assert.ok(asset.fileID && asset.finalFileID && asset.objectFacts.fingerprint &&
    asset.readBack.verified && asset.confirmedAt, '完整发布事实补齐');
  // 完整验证「恢复后可发布」，而不是只断言 confirmed。
  const published = await directPublish(env, ids, 'openid-worker', 'req-r5-publish',
    [{ uploadId: prepared.uploadId, fileID: asset.fileID, declared }]);
  assert.ok(published.recordId, JSON.stringify(published));
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  assert.equal(Object.values(env.db.data.site_record_receipts).length, 1);
  assert.equal(mediaAsset(env).recordId, published.recordId);
  // 停写下结果恢复仍可达，但不允许新发布。
  const env2 = setup(); const ids2 = await seed(env2); installSiteProof([ids2.projectId]);
  env2.setOpenid('openid-worker');
  const prepared2 = await env2.call('openid-worker', 'prepareSiteMediaUpload', {
    projectId: ids2.projectId, requestId: 'req-r5-maintenance', declared,
    scheduleId: ids2.scheduleId, scheduleVersion: 1, trade: '水电' });
  const stored2 = await env2.storage.upload({ cloudPath: prepared2.cloudPath,
    filePath: 'synthetic-r5b', openid: 'openid-worker', declared });
  const body2 = { action: 'confirmSiteMediaUpload', projectId: ids2.projectId,
    requestId: 'req-r5-maintenance', uploadId: prepared2.uploadId, fileID: stored2.fileID,
    scheduleId: ids2.scheduleId, scheduleVersion: 1, trade: '水电' };
  const run2 = env2.db.runTransaction.bind(env2.db);
  let n2 = 0;
  env2.db.runTransaction = async work => {
    if (++n2 === 2) throw new Error('synthetic commit failure');
    return run2(work);
  };
  await env2.siteMediaHandler(body2);
  env2.db.runTransaction = run2;
  env2.db.data.projects[ids2.projectId].siteRecordWriteMode = 'maintenance';
  const restored2 = await env2.siteMediaHandler({ action: 'getSiteMediaUploadResult',
    projectId: ids2.projectId, requestId: 'req-r5-maintenance', uploadId: prepared2.uploadId });
  assert.equal(restored2.found, true, '停写下只读结果恢复仍可达');
  await assert.rejects(directPublish(env2, ids2, 'openid-worker', 'req-r5-maintenance',
    [{ uploadId: prepared2.uploadId, fileID: stored2.fileID, declared }]),
  error => error && error.code === 'SITE_RECORD_NOT_WRITABLE', '停写不允许新发布');
});

test('R5 缺对象/读取失败/内容不符/到期/并行恢复：原因可区分，不丢原尝试', async () => {
  const cases = [
    ['缺对象', 'missing', e => { e.readBackMissingOnce = true; }, 'MEDIA_READBACK_UNAVAILABLE'],
    ['读取失败', 'readfail', e => { e.readBack = async () => { throw new Error('synthetic read error'); }; },
      'MEDIA_READBACK_UNAVAILABLE'],
    ['内容不符', 'mismatch', e => { e.readBackMismatchOnce = true; }, 'MEDIA_READBACK_MISMATCH']
  ];
  for (const [label, ascii, fault, expected] of cases) {
    const env = setup(); const ids = await seed(env);
    const p = await realPrepareAndConfirm(env, ids, 'req-r5-' + ascii);
    assert.equal(p.result.status, 'confirmed');
    // 人为把已确认资产回退到 frozen（模拟落库丢失），再按原候选核对。
    const asset = mediaAsset(env);
    env.db.data.media_assets[asset._id].finalization = sdkSetField({ state: 'frozen' });
    env.db.data.media_assets[asset._id].status = 'pending';
    fault(env.boundaries);
    const out = await env.siteMediaHandler({ action: 'getSiteMediaUploadResult',
      projectId: ids.projectId, requestId: 'req-r5-' + ascii, uploadId: asset._id });
    assert.equal(out.found, false, label);
    assert.equal(out.reason, expected, label);
    assert.match(out.note, /查无结果不证明/, label);
    assert.equal(finalObjects(env).length, 1, label + ' 零重复对象写');
  }
  // 到期：已写候选过期后仍允许只读核对（恢复路径不受意图 TTL 限制），不换路径。
  {
    const env = setup(); const ids = await seed(env);
    const p = await realPrepareAndConfirm(env, ids, 'req-r5-expired');
    const asset = mediaAsset(env);
    env.db.data.media_assets[asset._id].finalization = sdkSetField({ state: 'frozen' });
    env.db.data.media_assets[asset._id].status = 'pending';
    env.db.data.media_assets[asset._id].expiresAt = '2000-01-01T00:00:00.000Z';
    const out = await env.siteMediaHandler({ action: 'getSiteMediaUploadResult',
      projectId: ids.projectId, requestId: 'req-r5-expired', uploadId: asset._id });
    assert.equal(out.found, true, '到期只影响新写，不阻止已写候选的只读核对');
    assert.equal(out.dbPatched, true);
    // 但同一已过期意图不得再开启新的冻结/写入。
    const again = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-r5-expired', uploadId: asset._id,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(again.reused, true);
  }
  // 并行恢复：两个只读核对同时到达，只补写一次，不重复对象写。
  {
    const env = setup(); const ids = await seed(env);
    const p = await realPrepareAndConfirm(env, ids, 'req-r5-parallel');
    const asset = mediaAsset(env);
    env.db.data.media_assets[asset._id].finalization = sdkSetField({ state: 'frozen' });
    env.db.data.media_assets[asset._id].status = 'pending';
    const body = { action: 'getSiteMediaUploadResult', projectId: ids.projectId,
      requestId: 'req-r5-parallel', uploadId: asset._id };
    const [a, b] = await Promise.all([env.siteMediaHandler(body), env.siteMediaHandler(body)]);
    assert.equal(a.found && b.found, true);
    assert.equal(finalObjects(env).length, 1, '并行恢复零重复对象写');
    assert.equal(mediaAsset(env).finalization.state, 'confirmed');
  }
});

test('R6 页面：发送前落盘、上传未知保留原意图、离页晚回不发起新固化、写盘失败零发送', async () => {
  // ① 上传响应丢失：磁盘保留 prepared 原意图，prepare 不重复、不换路径。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'video', 1);
    const original = global.wx.cloud.uploadFile;
    global.wx.cloud.uploadFile = async args => {
      await original(args);
      throw Object.assign(new Error('synthetic upload response lost'), { errMsg: 'uploadFile:fail timeout' });
    };
    await page.submit(); await wait(80);
    global.wx.cloud.uploadFile = original;
    const disk = JSON.parse(env.drafts.get(DRAFT_KEY));
    assert.equal(disk.uploads.length, 1, '上传发送前已落盘原意图');
    assert.equal(disk.uploads[0].status, 'upload_unknown', '已发送但结果未知');
    assert.equal(disk.uploads[0].fileID, '');
    assert.ok(disk.uploads[0].uploadId && disk.uploads[0].cloudPath);
    const prepares = env.calls.filter(row => row.data.action === 'prepareSiteMediaUpload').length;
    assert.equal(prepares, 1);
    assert.equal([...env.storage.objects.keys()].filter(k => k.startsWith('temp/')).length, 1);
    assert.equal(env.boundaries.writeFinalCalls.length, 0, '上传未知未发起新固化');
    assert.equal(env.storage.uploadCalls.length, 1, '首次上传实际调用 1 次');
    const firstPath = env.storage.uploadCalls[0].cloudPath;
    // 跨页重建：按原 uploadId 只读核对；查无结果不证明上传未完成，不重传。
    page.onUnload();
    const rebuilt = await readyRecordPage(env, ids);
    assert.equal(rebuilt.requestId, disk.requestId);
    assert.equal(rebuilt.data.uploads.length, 1);
    await rebuilt.submit(); await wait(120);
    assert.equal(env.calls.filter(row => row.data.action === 'prepareSiteMediaUpload').length,
      prepares, '不重新签发第二路径');
    assert.equal(env.storage.uploadCalls.length, 1, '重建后 upload 调用仍为 1，零重传');
    assert.equal(env.storage.uploadCalls[0].cloudPath, firstPath, '不换路径');
    assert.equal(rebuilt.completed, false, '未知上传保持未决');
    assert.match(rebuilt.data.submitError, /不重传|不换号/);
    assert.equal([...env.storage.objects.keys()].filter(k => k.startsWith('temp/')).length, 1,
      '不产生第二个临时对象');
  }
  // ② 离页晚回：上传返回后页面已卸载，不得再发起 confirm/正式写/发布。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'video', 1);
    const original = global.wx.cloud.uploadFile;
    let release;
    const arrived = new Promise(resolve => {
      global.wx.cloud.uploadFile = async args => {
        const value = await original(args);
        resolve();
        await new Promise(r => { release = r; });
        return value;
      };
    });
    const pending = page.submit();
    await arrived;
    page.onUnload();
    release();
    await pending; await wait(60);
    global.wx.cloud.uploadFile = original;
    assert.equal(env.calls.filter(row => row.data.action === 'confirmSiteMediaUpload').length, 0);
    assert.equal(env.boundaries.writeFinalCalls.length, 0);
    assert.equal(env.calls.filter(row => row.data.action === 'publishSiteRecord').length, 0);
    const disk = JSON.parse(env.drafts.get(DRAFT_KEY));
    assert.equal(disk.uploads[0].status, 'uploaded', '只保存已上传事实，不写页面');
  }
  // ③ 写盘失败零发送：prepare 后的第一次进度落盘失败，uploadFile 不得被调用。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'video', 1);
    const originalSet = global.wx.setStorageSync;
    let writes = 0;
    global.wx.setStorageSync = (key, value) => {
      writes += 1;
      if (writes === 2) throw new Error('synthetic draft write failure');
      return originalSet(key, value);
    };
    const originalUpload = global.wx.cloud.uploadFile;
    let uploads = 0;
    global.wx.cloud.uploadFile = async args => { uploads += 1; return originalUpload(args); };
    await page.submit(); await wait(60);
    global.wx.setStorageSync = originalSet;
    global.wx.cloud.uploadFile = originalUpload;
    assert.equal(uploads, 0, '进度写盘失败零上传发送');
    assert.equal(env.boundaries.writeFinalCalls.length, 0);
    assert.equal(page.completed, false);
    assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'failed');
  }
  // ④ prepare 返回后切身份：完整作用域守卫阻止下一远端动作。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'video', 1);
    const original = global.wx.cloud.callFunction;
    global.wx.cloud.callFunction = async args => {
      const out = await original(args);
      if (args.data.action === 'prepareSiteMediaUpload') {
        global.wx.cloud.callFunction = original;
        env.setOpenid('openid-manager');
        await page.refresh();
      }
      return out;
    };
    await page.submit(); await wait(80);
    global.wx.cloud.callFunction = original;
    assert.equal(env.calls.filter(row => row.data.action === 'confirmSiteMediaUpload').length, 0);
    assert.equal(env.boundaries.writeFinalCalls.length, 0);
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  }
});

// ============ 14. R1-a / R1-b / R2-a / R5-a / R6-a 集中返修回归 ============
// 只替换外部 SDK、HTTPS、fs、进程、计时与 DB 边界；被测策略与真实导出入口不重写。

const { createRequire: r16CreateRequire } = require('node:module');
const realProbe = require('../cloudfunctions/siteMedia/probe');
const realPolicy = require('../cloudfunctions/siteMedia/policy');
const realPersistBounded = require('../cloudfunctions/siteMedia/bounded-read');
const MEMBER_ENTRY = path.join(__dirname, '../cloudfunctions/memberAccess/index.js');
const SITE_ENTRY = path.join(__dirname, '../cloudfunctions/siteMedia/index.js');

// vm 装载实际 exports.main；只注入外部 SDK/HTTPS/进程/文件系统与受审配置模块。
function actualEntry(entryPath, cloudStub, configOverride) {
  const localRequire = r16CreateRequire(entryPath);
  const exported = {};
  vm.runInNewContext(fs.readFileSync(entryPath, 'utf8'), {
    exports: exported,
    require: name => {
      if (name === 'wx-server-sdk') return cloudStub;
      if (configOverride && (name === './media-config' || name === './config')) return configOverride;
      return localRequire(name);
    },
    process: { env: { TCB_ENV: TARGET_ENV } },
    console: { error() {} },
    Buffer, URL, crypto, Date, Math, JSON, Promise, Error, Object, Array,
    String, Number, Boolean, setTimeout, clearTimeout, queueMicrotask
  }, { filename: entryPath });
  return exported.main;
}

// 两包共用的合成云边界：SDK 换链/正式写、HTTPS 读取、真实 probe 的 fs/进程/计时替身。
function makeActualCloud(env, binaryBytes) {
  const ledger = { spawn: 0, unlink: 0, rmdir: 0, urls: 0, writes: 0 };
  let who = 'openid-worker';
  const binary = binaryBytes || Buffer.from('synthetic-fixed-binary');
  let offset = 0;
  const fsImpl = {
    lstatSync: () => ({ size: binary.length, isFile: () => true, isSymbolicLink: () => false }),
    openSync: () => 7,
    readSync: (fd, out) => { const n = binary.copy(out, 0, offset); offset += n; return n; },
    closeSync() {}, mkdtempSync: () => '/synthetic/owned', writeFileSync() {},
    unlinkSync() { ledger.unlink += 1; }, rmdirSync() { ledger.rmdir += 1; }
  };
  const timers = {
    rows: [],
    setTimeout(fn, ms) { const row = { fn, ms, active: true }; this.rows.push(row); return row; },
    clearTimeout(row) { if (row) row.active = false; },
    fire(i) { const row = this.rows[i]; if (row && row.active) row.fn(); }
  };
  const cfg = { ...env.mediaConfig, enabled: true, envId: TARGET_ENV,
    bucket: SYNTHETIC_BUCKET, probeBinaryPath: '/synthetic/probe',
    probeBinaryExpectedSize: binary.length, probeBinarySha256: sha256(binary) };
  const good = Buffer.from(JSON.stringify({
    format: { format_name: cfg.allowedFormatNames[0], duration: '15' },
    streams: [{ codec_type: 'video', duration: '15' }]
  }));
  const spawnImpl = () => {
    ledger.spawn += 1;
    const child = new R16Emitter();
    child.stdout = new R16Emitter(); child.stderr = new R16Emitter();
    child.kill = () => true;
    queueMicrotask(() => { child.stdout.emit('data', good); child.emit('close', 0, null); });
    return child;
  };
  const https = { get(url, opts, cb) {
    const req = new R16Emitter();
    req.setTimeout = () => req; req.destroy = () => {};
    const cloudPath = new URL(url).pathname.slice(1);
    const object = env.storage.objects.get(cloudPath);
    const bytes = object ? (object.finalBytes || Buffer.alloc(object.bytes, 0x41)) : null;
    queueMicrotask(() => {
      const res = new R16Emitter();
      res.statusCode = bytes ? 200 : 404;
      res.headers = bytes ? { 'content-length': String(bytes.length) } : {};
      res.destroy = () => {};
      cb(res);
      if (bytes) { res.emit('data', bytes); res.emit('end'); }
    });
    return req;
  } };
  const cloud = {
    init() {}, DYNAMIC_CURRENT_ENV: 'synthetic-dynamic',
    database: () => env.db,
    getWXContext: () => ({ APPID, OPENID: who, ENV: TARGET_ENV }),
    getTempFileURL: async ({ fileList }) => {
      ledger.urls += 1;
      return { fileList: fileList.map(row => ({ status: 0,
        tempFileURL: 'https://synthetic-private.local/' + cloudPathFrom(row.fileID) })) };
    },
    uploadFile: async ({ cloudPath, fileContent }) => {
      ledger.writes += 1;
      env.storage.objects.set(cloudPath, { finalBytes: Buffer.from(fileContent),
        bytes: fileContent.length });
      return { fileID: `cloud://${TARGET_ENV}.${SYNTHETIC_BUCKET}/${cloudPath}` };
    },
    https,
    probeDeps: { fsImpl, spawnImpl, timers, cryptoImpl: crypto,
      osImpl: { tmpdir: () => '/synthetic' }, pathImpl: path.posix }
  };
  return { cloud, cfg, ledger, timers, setOpenid: value => { who = value; } };
}

test('R1-a 两包实际 exports.main：合成 prepare→confirm→publish→授权查看，产品自装依赖', async () => {
  const env = setup(); const ids = await seed(env);
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  Object.assign(env.db.data.schedules[ids.scheduleId],
    { startDate: today, endDate: today, restDays: [] });
  const { cloud, cfg, ledger, timers } = makeActualCloud(env);
  const memberMain = actualEntry(MEMBER_ENTRY, cloud, cfg);
  const siteMain = actualEntry(SITE_ENTRY, cloud, cfg);
  const declared = declaredFor('video', { durationSeconds: 15,
    capturedAt: today + ' 09:30:00' });
  const requestId = 'req-r1a-actual-chain';
  // ① 实际 memberAccess 入口准备上传：不再因 mediaPersist 未装配被永久拒绝。
  const prepared = await memberMain({ action: 'prepareSiteMediaUpload',
    projectId: ids.projectId, requestId, declared,
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.ok(prepared.uploadId && prepared.cloudPath);
  assert.notEqual(prepared.code, 'MEDIA_CONFIRM_UNAVAILABLE');
  // 客户端临时上传（外部动作替身）。
  const tempFileID = `cloud://${TARGET_ENV}.${SYNTHETIC_BUCKET}/${prepared.cloudPath}`;
  await env.storage.upload({ cloudPath: prepared.cloudPath, filePath: 'synthetic-r1a',
    openid: 'openid-worker', declared });
  // ② 实际 siteMedia 入口执行真实新 probe 与真实边界，完成固化。
  const confirmed = await siteMain({ action: 'confirmSiteMediaUpload',
    projectId: ids.projectId, requestId, uploadId: prepared.uploadId,
    fileID: tempFileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  assert.equal(confirmed.status, 'confirmed', JSON.stringify(confirmed));
  assert.equal(ledger.spawn, 1, '真实 probe 被实际执行，不是整体替换的替身');
  assert.equal(ledger.unlink, 1); assert.equal(ledger.rmdir, 1);
  assert.ok(timers.rows.every(row => !row.active), '检测计时器无残留');
  assert.equal(ledger.writes, 1, '正式候选只写一次');
  const asset = mediaAsset(env);
  assert.equal(asset.finalization.state, 'confirmed');
  // ③ 实际 memberAccess 入口发布：发布前观察用同源有界回读，不依赖 headObject。
  const published = await memberMain({ action: 'publishSiteRecord',
    projectId: ids.projectId, requestId, scheduleId: ids.scheduleId,
    scheduleVersion: 1, trade: '水电', location: '厨房', note: '虚构测试：现场说明',
    media: [{ uploadId: prepared.uploadId, fileID: asset.fileID, declared }] });
  assert.ok(published.recordId, JSON.stringify(published));
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  assert.equal(Object.values(env.db.data.site_record_receipts).length, 1);
  assert.equal(mediaAsset(env).recordId, published.recordId);
  // ④ 同项目成员按 recordId/mediaId 授权查看正式对象。
  const access = await memberMain({ action: 'getSiteRecordMediaAccess',
    projectId: ids.projectId, recordId: published.recordId, mediaId: prepared.uploadId });
  assert.ok(access.url && access.url.startsWith('https://synthetic-private.local/'));
  assert.ok(!JSON.stringify(access).includes('cloud://'), '不回显私有 fileID');
  assert.equal(access.platformMaxAgeSeconds, null);
  // ⑤ 真实默认配置仍关闭：不拦截配置模块时 prepare 固定拒绝，且不是依赖缺失码。
  const closedMain = actualEntry(MEMBER_ENTRY, cloud, null);
  const closed = await closedMain({ action: 'prepareSiteMediaUpload',
    projectId: ids.projectId, requestId: 'req-r1a-closed', declared,
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  assert.equal(closed.code, 'ENTRY_DISABLED');
  assert.notEqual(closed.code, 'MEDIA_CONFIRM_UNAVAILABLE');
});

test('R1-b 真实新 probe：清理失败禁止正式写、非 Buffer 拒绝、首错与单次终止、订阅失败有界收尾', async () => {
  const binary = Buffer.from('synthetic-fixed-binary');
  function runtime(mode) {
    const ledger = { kill: 0, unlink: 0, rmdir: 0, spawn: 0 };
    let offset = 0;
    const fsImpl = {
      lstatSync: () => ({ size: binary.length, isFile: () => true, isSymbolicLink: () => false }),
      openSync: () => 7,
      readSync: (fd, out) => { const n = binary.copy(out, 0, offset); offset += n; return n; },
      closeSync() {}, mkdtempSync: () => '/synthetic/owned', writeFileSync() {},
      unlinkSync() { ledger.unlink += 1; if (mode === 'cleanup') throw new Error('synthetic unlink EIO'); },
      rmdirSync() { ledger.rmdir += 1; if (mode === 'cleanup') throw new Error('synthetic rmdir EIO'); }
    };
    const timers = { rows: [], setTimeout(fn, ms) { const row = { fn, ms, active: true }; this.rows.push(row); return row; },
      clearTimeout(row) { if (row) row.active = false; }, fire(i) { const r = this.rows[i]; if (r && r.active) r.fn(); } };
    const cfg = { ...require('../cloudfunctions/siteMedia/config'),
      probeBinaryPath: '/synthetic/probe', probeBinaryExpectedSize: binary.length,
      probeBinarySha256: sha256(binary) };
    const good = Buffer.from(JSON.stringify({ format: { format_name: cfg.allowedFormatNames[0], duration: '15' },
      streams: [{ codec_type: 'video', duration: '15' }] }));
    const child = new R16Emitter();
    child.stdout = new R16Emitter(); child.stderr = new R16Emitter();
    child.kill = () => { ledger.kill += 1; return true; };
    if (mode === 'subscribe') child.stdout.on = () => { throw new Error('synthetic subscription failure'); };
    const spawnImpl = () => {
      ledger.spawn += 1;
      queueMicrotask(() => {
        if (mode === 'subscribe') return;
        if (mode === 'nonbuffer') child.stderr.emit('data', 'synthetic stderr text');
        if (mode === 'multiple') {
          child.stdout.emit('data', Buffer.alloc(65537));
          child.stderr.emit('error', new Error('synthetic second error'));
        } else child.stdout.emit('data', good);
        child.emit('close', 0, null);
      });
      return child;
    };
    return { ledger, timers, child, args: { bytes: Buffer.from('synthetic-input'), config: cfg,
      mediaType: 'video',
      fsImpl, cryptoImpl: crypto, osImpl: { tmpdir: () => '/synthetic' },
      pathImpl: path.posix, spawnImpl, timers } };
  }
  // 良形对照：真实 probe 通过、清理各一次、无残留计时器。
  {
    const rt = runtime('positive');
    const out = await realProbe.detectProbe(rt.args);
    assert.equal(out.verdict, 'pass', JSON.stringify(out));
    assert.equal(out.cleanup, 'CONFIRMED');
    assert.equal(rt.ledger.unlink, 1); assert.equal(rt.ledger.rmdir, 1);
    assert.equal(rt.ledger.kill, 0);
    assert.ok(rt.timers.rows.every(row => !row.active));
    assert.equal(out.lifecycle.closeUnknown, false);
  }
  // 清理失败：独立收尾事实、禁止正式写（真实固化出口）。
  {
    const rt = runtime('cleanup');
    const out = await realProbe.detectProbe(rt.args);
    assert.equal(out.verdict, 'fail');
    assert.equal(out.reason, 'PROBE_CLEANUP_FAILED');
    assert.equal(out.cleanup, 'PARTIAL_UNCONFIRMED');
    const env = setup(); const ids = await seed(env);
    const assets = await directUpload(env, ids, 'openid-worker', 'req-r1b-cleanup',
      { type: 'video', count: 1, skipConfirm: true });
    env.boundaries.detect = async () => out;   // 未经改写的真实检测结果
    const pipeline = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-r1b-cleanup', uploadId: assets[0].uploadId,
      fileID: assets[0].fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.notEqual(pipeline.status, 'confirmed');
    assert.equal(pipeline.code, 'MEDIA_DETECTION_CLEANUP_FAILED');
    assert.equal(env.boundaries.writeFinalCalls.length, 0, '清理失败禁止正式写');
    assert.equal(mediaAsset(env).finalization, null);
  }
  // 非 Buffer stderr：不再被忽略。
  {
    const rt = runtime('nonbuffer');
    const out = await realProbe.detectProbe(rt.args);
    assert.equal(out.verdict, 'fail');
    assert.equal(out.reason, 'PROBE_OUTPUT_TYPE');
    assert.ok(rt.timers.rows.every(row => !row.active));
  }
  // 超限后再 error：保留首错、单次 kill、无残留回收计时器。
  {
    const rt = runtime('multiple');
    const out = await realProbe.detectProbe(rt.args);
    assert.equal(out.reason, 'PROBE_OUTPUT_TOO_LARGE', JSON.stringify(out));
    assert.equal(rt.ledger.kill, 1);
    assert.ok(rt.timers.rows.every(row => !row.active));
    const frozen = JSON.stringify({ verdict: out.verdict, reason: out.reason });
    assert.doesNotThrow(() => rt.child.emit('error', new Error('late')));
    assert.equal(JSON.stringify({ verdict: out.verdict, reason: out.reason }), frozen);
  }
  // 流订阅抛错：不逃逸，仍一次终止 + 有界关闭确认；关闭未知不清理临时输入。
  {
    const rt = runtime('subscribe');
    const pending = realProbe.detectProbe(rt.args); // 合成计时器需手动推进
    for (let i = 0; i < 5 && rt.timers.rows.length === 0; i++) await wait(1);
    assert.equal(rt.ledger.kill, 1, '订阅失败仍请求一次终止');
    assert.equal(rt.timers.rows.filter(row => row.active).length, 1, '有界 close 等待计时器已注册');
    assert.equal(rt.ledger.unlink, 0, '关闭未知不清理临时输入');
    rt.timers.fire(0);
    const out = await pending;
    assert.equal(out.verdict, 'unknown');
    assert.equal(out.cleanup, 'NOT_ATTEMPTED_CLOSE_UNKNOWN');
    assert.equal(out.lifecycle.closeUnknown, true);
    assert.ok(rt.timers.rows.every(row => !row.active), '结算后计时器收尾');
  }
  // 源码观察：有限差分来源仍为受审实现，函数名锚点不替代上面的行为验证。
  const src = fs.readFileSync(path.join(__dirname, '../cloudfunctions/siteMedia/probe.js'), 'utf8');
  assert.ok(src.includes('killRequested') && src.includes('PARTIAL_UNCONFIRMED') &&
    src.includes('PROBE_OUTPUT_TYPE') && src.includes('firstFailure'));
});

test('R2-a 对外错误固定映射：已知码/未知码/无 URL 哨兵与 Windows 路径均不回显', async () => {
  const knownSentinel = 'synthetic-private-sentinel';
  const known = realPolicy.classifyError({ code: 'REQUEST_ERROR', message: knownSentinel });
  assert.equal(known.code, 'REQUEST_ERROR');
  assert.equal(known.message, realPolicy.classifyError({ code: 'REQUEST_ERROR' }).message);
  assert.ok(!JSON.stringify(known).includes(knownSentinel));
  const windowsPath = 'C://private//site-media//secret-token';
  const unknown = realPolicy.classifyError({ code: 'SYNTHETIC_TRANSPORT_ERROR',
    message: windowsPath + '?token=abcdef' });
  assert.equal(unknown.code, 'SERVER_ERROR');
  assert.ok(!JSON.stringify(unknown).includes('secret-token'));
  assert.ok(!JSON.stringify(unknown).includes('abcdef'));
  assert.equal(unknown.facts.reason, null, 'facts 只从受控白名单投影');
  const injected = realPolicy.classifyError({ code: 'NO_ACCESS',
    message: 'ignore-me', facts: { url: 'https://evil.local/x', token: 'abc',
      path: '/synthetic/secret', reason: 'controlled' } });
  assert.ok(!JSON.stringify(injected).includes('evil.local'));
  assert.ok(!JSON.stringify(injected).includes('/synthetic/secret'));
  assert.equal(injected.facts.reason, null, 'R2-b：非受控枚举值一律归 null');
  // 完整处理器：外部 readTemp 抛已知码哨兵，响应仍固定公开提示。
  const env = setup(); const ids = await seed(env);
  const assets = await directUpload(env, ids, 'openid-worker', 'req-r2a', { type: 'video', count: 1, skipConfirm: true });
  env.boundaries.readTemp = async () => {
    throw Object.assign(new Error(knownSentinel), { code: 'REQUEST_ERROR' });
  };
  const out = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
    projectId: ids.projectId, requestId: 'req-r2a', uploadId: assets[0].uploadId,
    fileID: assets[0].fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  assert.equal(out.code, 'REQUEST_ERROR');
  assert.ok(!JSON.stringify(out).includes(knownSentinel));
  assert.equal(out.message, known.message);
});

test('R5-a 缺对象分类诚实收敛：真实 HTTP404/换链失败/空形状均保守未决', async () => {
  // 真实默认 readBack：SDK 换链成功但 HTTP 404，产品不得判成「对象不存在」。
  {
    const env = setup(); const ids = await seed(env);
    const assets = await directUpload(env, ids, 'openid-worker', 'req-r5a-404',
      { type: 'video', count: 1 });
    const asset = mediaAsset(env);
    env.db.data.media_assets[asset._id].finalization = { state: 'frozen' };
    env.db.data.media_assets[asset._id].status = 'pending';
    const real = realPersistBounded.createCloudBoundaries({ config: env.mediaConfig,
      cloud: { uploadFile: async () => { throw new Error('unexpected write'); },
        getTempFileURL: async () => ({ fileList: [{ status: 0,
          tempFileURL: 'https://synthetic-private.local/' + asset.finalCloudPath }] }) },
      https: { get(url, opts, callback) {
        const req = new R16Emitter(); req.setTimeout = () => req; req.destroy = () => {};
        queueMicrotask(() => { const res = new R16Emitter(); res.statusCode = 404;
          res.headers = {}; res.destroy = () => {}; callback(res); });
        return req;
      } },
      detectProbe: async () => { throw new Error('unexpected probe'); } });
    env.boundaries.readBack = real.readBack;
    const out = await env.siteMediaHandler({ action: 'getSiteMediaUploadResult',
      projectId: ids.projectId, requestId: 'req-r5a-404', uploadId: assets[0].uploadId });
    assert.equal(out.found, false);
    assert.equal(out.reason, 'MEDIA_READBACK_UNAVAILABLE');
    assert.match(out.note, /查无结果不证明/);
    assert.equal(env.boundaries.writeFinalCalls.length, 1, '零重写');
  }
  // 换链失败同样不得判成缺对象。
  {
    const env = setup(); const ids = await seed(env);
    const assets = await directUpload(env, ids, 'openid-worker', 'req-r5a-url',
      { type: 'video', count: 1 });
    const asset = mediaAsset(env);
    env.db.data.media_assets[asset._id].finalization = { state: 'frozen' };
    env.db.data.media_assets[asset._id].status = 'pending';
    env.boundaries.readBack = async () => {
      throw Object.assign(new Error('private link denied'), { code: 'TEMP_URL_FAILED' });
    };
    const out = await env.siteMediaHandler({ action: 'getSiteMediaUploadResult',
      projectId: ids.projectId, requestId: 'req-r5a-url', uploadId: assets[0].uploadId });
    assert.equal(out.found, false);
    assert.equal(out.reason, 'MEDIA_READBACK_UNAVAILABLE');
  }
  // 替身 null 形状不再产出 MISSING（不编造空 Buffer 凑分类）。
  {
    const env = setup(); const ids = await seed(env);
    const assets = await directUpload(env, ids, 'openid-worker', 'req-r5a-null',
      { type: 'video', count: 1 });
    const asset = mediaAsset(env);
    env.db.data.media_assets[asset._id].finalization = { state: 'frozen' };
    env.db.data.media_assets[asset._id].status = 'pending';
    env.boundaries.readBackMissingOnce = true;
    const out = await env.siteMediaHandler({ action: 'getSiteMediaUploadResult',
      projectId: ids.projectId, requestId: 'req-r5a-null', uploadId: assets[0].uploadId });
    assert.equal(out.reason, 'MEDIA_READBACK_UNAVAILABLE');
    assert.notEqual(out.reason, 'MEDIA_READBACK_MISSING');
  }
  // 恢复补齐后发布主路径不重构（沿用已通过结论）。
  const src = fs.readFileSync(path.join(__dirname,
    '../cloudfunctions/memberAccess/site-media-persist.js'), 'utf8');
  assert.ok(src.includes('缺对象分类尚未取得平台证据'));
});

test('R6-a 上传阶段：实际成功丢响应/未成功但未知/确认后复用/页面失效，断言实际调用与路径', async () => {
  // ① 实际上传成功但丢响应：只核对原意图，不重传、不换路径、不写正式候选。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'video', 1);
    const original = global.wx.cloud.uploadFile;
    global.wx.cloud.uploadFile = async args => {
      await original(args);
      throw Object.assign(new Error('synthetic response lost'), { errMsg: 'uploadFile:fail timeout' });
    };
    await page.submit(); await wait(80);
    global.wx.cloud.uploadFile = original;
    const disk = JSON.parse(env.drafts.get(DRAFT_KEY));
    assert.equal(disk.uploads[0].status, 'upload_unknown');
    assert.equal(env.storage.uploadCalls.length, 1, '实际上传调用 1 次');
    const path0 = env.storage.uploadCalls[0].cloudPath;
    page.onUnload();
    const rebuilt = await readyRecordPage(env, ids);
    await rebuilt.submit(); await wait(120);
    assert.equal(env.storage.uploadCalls.length, 1, '重建后零重传');
    assert.equal(env.storage.uploadCalls[0].cloudPath, path0, '不换路径');
    assert.equal(rebuilt.completed, false, '页面保持未决');
    assert.equal(env.boundaries.writeFinalCalls.length, 0, 'DB/对象无新固化');
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  }
  // ② 未成功但结果未知：对象未创建，仍不凭固化查无结果重传。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'video', 1);
    env.storage.failUploadAt = 0;
    await page.submit(); await wait(80);
    assert.equal(env.storage.uploadCalls.length, 1);
    assert.equal([...env.storage.objects.keys()].filter(k => k.startsWith('temp/')).length, 0);
    assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).uploads[0].status, 'upload_unknown');
    await page.submit(); await wait(100);
    assert.equal(env.storage.uploadCalls.length, 1, '未知阶段不重传');
  }
  // ③ 已确认件复用：再次提交不重传、不重复正式写。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'video', 1);
    await page.submit(); await wait(140);
    assert.equal(page.completed, true);
    const uploads = env.storage.uploadCalls.length;
    const writes = env.boundaries.writeFinalCalls.length;
    await page.submit(); await wait(80);
    assert.equal(env.storage.uploadCalls.length, uploads, '确认后复用不重传');
    assert.equal(env.boundaries.writeFinalCalls.length, writes, '不重复正式写');
    assert.equal(Object.values(env.db.data.site_records).length, 1);
  }
  // ④ 页面失效：上传晚回只保存落盘事实，不发起 confirm/正式写/publish。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'video', 1);
    const original = global.wx.cloud.uploadFile;
    let release;
    const arrived = new Promise(resolve => {
      global.wx.cloud.uploadFile = async args => {
        const value = await original(args);
        resolve();
        await new Promise(r => { release = r; });
        return value;
      };
    });
    const pending = page.submit();
    await arrived;
    page.onUnload();
    release();
    await pending; await wait(60);
    global.wx.cloud.uploadFile = original;
    assert.equal(env.calls.filter(row => row.data.action === 'confirmSiteMediaUpload').length, 0);
    assert.equal(env.boundaries.writeFinalCalls.length, 0);
    assert.equal(env.calls.filter(row => row.data.action === 'publishSiteRecord').length, 0);
    assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).uploads[0].status, 'uploaded');
  }
});

// ============ 15. R6-b / R2-b / R1-c 收尾回归 ============
// 真实页面→客户端→处理器链路；只替换 SDK、HTTPS、fs、进程、计时与 DB 外部边界。

test('R6-b 发送窗口：在途占用后重建零重传、旧快照不得降级、回调落盘失败不退回可重发', async () => {
  // ① 上传实际已写临时对象、响应仍挂起 → 离页重建 → 再次提交不得重传同一路径。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'video', 1);
    const original = global.wx.cloud.uploadFile;
    let release; let arrived;
    const arrival = new Promise(resolve => { arrived = resolve; });
    global.wx.cloud.uploadFile = async args => {
      const value = await original(args);
      arrived();
      await new Promise(resolve => { release = resolve; });
      return value;
    };
    const pending = page.submit();
    await arrival;
    const path0 = env.storage.uploadCalls[0].cloudPath;
    assert.equal(env.storage.uploadCalls.length, 1, '首次上传实际调用 1 次');
    assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).uploads[0].status, 'sending',
      '上传调用开始后磁盘必须是「已占用发送、可能已发生」');
    page.onUnload();
    const rebuilt = await readyRecordPage(env, ids);
    assert.equal(rebuilt.data.uploads[0].status, 'sending');
    await rebuilt.submit(); await wait(80);
    assert.equal(env.storage.uploadCalls.length, 1, '在途占用后重建零重传');
    assert.equal(env.storage.uploadCalls[0].cloudPath, path0, '不换路径');
    assert.equal(rebuilt.completed, false, '未知保持未决，不写成恢复成功');
    assert.match(rebuilt.data.submitError, /未知|核对/);
    assert.equal(env.boundaries.writeFinalCalls.length, 0, '未发起新固化');
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
    // 旧页晚回：只保存「已上传」事实，不发起 confirm。
    const checks = env.calls.filter(row => row.name === 'siteMedia' &&
      row.data.action === 'getSiteMediaUploadResult').length;
    assert.equal(checks, 1, '重建只读核对原意图一次');
    release(); await pending; await wait(20);
    global.wx.cloud.uploadFile = original;
    assert.equal(env.calls.filter(row => row.name === 'siteMedia' &&
      row.data.action === 'confirmSiteMediaUpload').length, 0, '离页晚回不发起固化');
    assert.equal(env.storage.uploadCalls.length, 1, '晚回也不补传');
  }
  // ② 新页先恢复 sending，旧页随后落盘 upload_unknown，新页提交不得把进度退回 prepared。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'video', 1);
    const original = global.wx.cloud.uploadFile;
    let release; let arrived;
    const arrival = new Promise(resolve => { arrived = resolve; });
    global.wx.cloud.uploadFile = async args => {
      await original(args);
      arrived();
      await new Promise(resolve => { release = resolve; });
      throw Object.assign(new Error('synthetic response lost'), { errMsg: 'uploadFile:fail timeout' });
    };
    const pending = page.submit();
    await arrival;
    const second = await readyRecordPage(env, ids);
    assert.equal(second.data.uploads[0].status, 'sending', '新页先恢复发送占用');
    release(); await pending; await wait(30);
    global.wx.cloud.uploadFile = original;
    assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).uploads[0].status, 'upload_unknown',
      '旧页失败回调已成功落盘未知');
    await second.submit(); await wait(80);
    assert.equal(env.storage.uploadCalls.length, 1, '旧快照不得把未知退回可重发并重传');
    assert.equal(second.completed, false);
    assert.match(second.data.submitError, /更靠后的影像上传进度|核对/);
    assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).uploads[0].status, 'upload_unknown',
      '磁盘上的未知事实未被降级');
    assert.equal(env.boundaries.writeFinalCalls.length, 0);
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  }
  // ③ 上传成功但响应丢失，写 upload_unknown 落盘失败：磁盘停在 sending，重建也不重传。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'video', 1);
    const originalUpload = global.wx.cloud.uploadFile;
    const originalSet = global.wx.setStorageSync;
    global.wx.cloud.uploadFile = async args => {
      await originalUpload(args);
      throw Object.assign(new Error('synthetic response lost'), { errMsg: 'uploadFile:fail timeout' });
    };
    global.wx.setStorageSync = (key, value) => {
      if (key === DRAFT_KEY && JSON.parse(value).uploads.some(row => row.status === 'upload_unknown')) {
        throw new Error('synthetic durable write failed');
      }
      return originalSet(key, value);
    };
    await page.submit(); await wait(60);
    global.wx.cloud.uploadFile = originalUpload;
    global.wx.setStorageSync = originalSet;
    const disk = JSON.parse(env.drafts.get(DRAFT_KEY));
    assert.equal(disk.uploads[0].status, 'sending', '回调落盘失败不得退回可重发状态');
    assert.equal(env.storage.uploadCalls.length, 1);
    page.onUnload();
    const rebuilt = await readyRecordPage(env, ids);
    await rebuilt.submit(); await wait(80);
    assert.equal(env.storage.uploadCalls.length, 1, '落盘失败后重建零重传');
    assert.equal(rebuilt.completed, false);
    assert.equal(env.boundaries.writeFinalCalls.length, 0);
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  }
});

test('R6-b 对照：正常单发一次、明确发送前失败可修复、草稿阶段单调守卫', async () => {
  // 正常单发：上传 1 次、正式写 1 次、页面成功终态、草稿 published。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'video', 1);
    await page.submit(); await wait(160);
    assert.equal(page.completed, true);
    assert.equal(env.storage.uploadCalls.length, 1);
    assert.equal(env.boundaries.writeFinalCalls.length, 1);
    const disk = JSON.parse(env.drafts.get(DRAFT_KEY));
    assert.equal(disk.state, 'published');
    assert.equal(disk.uploads[0].status, 'confirmed');
    assert.equal(Object.values(env.db.data.site_records).length, 1);
  }
  // 明确发送前失败：占用发送写盘失败 → 零发送；恢复后按原路径只发一次并成功发布。
  {
    const env = setup(); const ids = await seed(env);
    const page = await readyRecordPage(env, ids);
    await fillAndCapture(page, 'video', 1);
    const originalSet = global.wx.setStorageSync;
    global.wx.setStorageSync = (key, value) => {
      if (key === DRAFT_KEY &&
          (JSON.parse(value).uploads || []).some(row => row.status === 'sending')) {
        throw new Error('synthetic durable write failed');
      }
      return originalSet(key, value);
    };
    await page.submit(); await wait(60);
    global.wx.setStorageSync = originalSet;
    assert.equal(env.storage.uploadCalls.length, 0, '占用发送写盘失败零发送');
    const staged = JSON.parse(env.drafts.get(DRAFT_KEY));
    assert.equal(staged.uploads[0].status, 'prepared', '磁盘停在确证未发送');
    await page.submit(); await wait(160);
    assert.equal(env.storage.uploadCalls.length, 1, '修复后只发一次');
    assert.equal(env.storage.uploadCalls[0].cloudPath, staged.uploads[0].cloudPath, '不换路径');
    assert.equal(env.calls.filter(row => row.data.action === 'prepareSiteMediaUpload').length, 1);
    assert.equal(page.completed, true);
    assert.equal(Object.values(env.db.data.site_records).length, 1);
  }
  // 草稿层守卫：降级、改号改路径、丢弃已发送进度都被拒绝；升级允许。
  {
    const env = setup();
    const draftMod = require('../miniprogram/utils/site-record-draft');
    const declared = declaredFor('image');
    const record = status => ({
      schema: draftMod.SCHEMA, envId: TARGET_ENV, userId: 'u_synthetic_worker_full_id',
      projectId: 'p_synthetic', requestId: 'req-guard', scheduleId: 's_synthetic', scheduleVersion: 1,
      location: '厨房', note: '说明',
      media: [{ id: 'm1', mediaType: 'image', source: 'camera', path: 'wxfile://guard',
        capturedAt: `${TODAY} 09:30:00`, declared }],
      uploads: [{ mediaId: 'm1', uploadId: 'mu_1', cloudPath: 'temp/site-records/p/x/mu_1.jpg',
        fileID: status === 'uploaded' || status === 'confirmed' ? `cloud://${TARGET_ENV}.${SYNTHETIC_BUCKET}/x` : '',
        declared, status }],
      state: 'uploading', createdAt: NOW.toISOString(), updatedAt: NOW.toISOString()
    });
    assert.equal(draftMod.save(record('upload_unknown')).state, 'uploading');
    for (const status of ['prepared', 'sending']) {
      assert.throws(() => draftMod.save(record(status)),
        error => error && error.code === 'DRAFT_PROGRESS_REGRESSION', status + ' 不得覆盖未知');
    }
    assert.equal(draftMod.finish('req-guard', { uploads: record('prepared').uploads }), false,
      'finish 同样拒绝降级');
    assert.equal(draftMod.finish('req-guard', { uploads: [] }), false, '不得丢弃已发送进度');
    const renumbered = record('upload_unknown');
    renumbered.uploads[0].uploadId = 'mu_2';
    assert.throws(() => draftMod.save(renumbered),
      error => error && error.code === 'DRAFT_PROGRESS_REGRESSION', '不得换号');
    assert.equal(draftMod.finish('req-guard', { uploads: record('uploaded').uploads }), true,
      '同号升级（未知→已上传）允许');
  }
});

test('R2-b facts 值契约：类型/枚举/摘要/编号受控，外部同名 facts 不作为可信事实', async () => {
  const digest = 'a'.repeat(64);
  const projected = realPolicy.projectFacts({
    attempted: true, readTemp: 'yes', detected: 1, frozen: false, written: null,
    readBack: {}, confirmed: [], closeUnknown: 'true', cleanup: 'synthetic-cleanup',
    attemptId: 'att_1', primaryFailure: 'NOT_A_CODE', contentSha256: digest,
    contentBytes: 2048, finalPathVerified: true, toolSha256: 'XYZ', reason: { internal: 'x' }
  });
  assert.deepEqual(Object.keys(projected).sort(), [...realPolicy.FACT_KEYS].sort(), '键集合固定');
  assert.equal(projected.attempted, true);
  assert.equal(projected.readTemp, null, '非布尔归 null');
  assert.equal(projected.detected, null);
  assert.equal(projected.frozen, false);
  assert.equal(projected.written, null);
  assert.equal(projected.readBack, null, '任意对象归 null');
  assert.equal(projected.confirmed, null, '数组归 null');
  assert.equal(projected.closeUnknown, null);
  assert.equal(projected.cleanup, null, '非枚举清理值归 null');
  assert.equal(projected.attemptId, 'att_1', '服务端编号形状保留');
  assert.equal(projected.primaryFailure, null, '非固定原因码归 null');
  assert.equal(projected.contentSha256, digest, '合法摘要保留');
  assert.equal(projected.contentBytes, 2048);
  assert.equal(projected.finalPathVerified, true);
  assert.equal(projected.toolSha256, null, '非摘要形状归 null');
  assert.equal(projected.reason, null, '任意对象原因归 null');
  assert.equal(realPolicy.projectFacts({ contentBytes: 20 * 1024 * 1024 + 1 }).contentBytes, null);
  assert.equal(realPolicy.projectFacts({ contentBytes: -1 }).contentBytes, null);
  assert.equal(realPolicy.projectFacts({ contentBytes: Number.MAX_SAFE_INTEGER }).contentBytes, null);
  assert.equal(realPolicy.projectFacts({ attemptId: 'att/../x' }).attemptId, null);
  assert.equal(realPolicy.projectFacts({ reason: 'NO_ACCESS' }).reason, 'NO_ACCESS', '固定原因码保留');
  // 外部异常：已知码也只回固定文案，且 facts 一律不投影（即使键名合法、值也合法）。
  const external = realPolicy.classifyError({ code: 'REQUEST_ERROR',
    message: 'synthetic-private-message',
    facts: { reason: 'NO_ACCESS', attemptId: 'att_1', contentBytes: 10 } });
  assert.equal(external.code, 'REQUEST_ERROR');
  assert.ok(!JSON.stringify(external).includes('synthetic-private-message'));
  assert.equal(external.facts.reason, null);
  assert.equal(external.facts.attemptId, null);
  assert.equal(external.facts.contentBytes, null);
  const internal = realPolicy.classifyError({ code: 'REQUEST_ERROR',
    facts: { reason: 'NO_ACCESS', attemptId: 'att_1', contentBytes: 10 } }, true);
  assert.equal(internal.facts.reason, 'NO_ACCESS', '产品内部事实按契约保留');
  assert.equal(internal.facts.attemptId, 'att_1');
  assert.equal(internal.facts.contentBytes, 10);
  assert.equal(realPolicy.classifyError({ code: 'SYNTHETIC_UNKNOWN' }).code, 'SERVER_ERROR');
  // 完整处理器：外部 readTemp 抛已知码并附任意对象 facts，响应不得反射。
  {
    const env = setup(); const ids = await seed(env);
    const sentinel = 'synthetic-private-facts-sentinel';
    const assets = await directUpload(env, ids, 'openid-worker', 'req-r2b-facts',
      { type: 'video', count: 1, skipConfirm: true });
    env.boundaries.readTemp = async () => {
      throw Object.assign(new Error('synthetic-message-must-not-echo'), {
        code: 'REQUEST_ERROR',
        facts: { reason: { internal: sentinel }, cleanup: sentinel, url: sentinel,
          attemptId: sentinel, contentBytes: 1.5, confirmed: 'true' }
      });
    };
    const out = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-r2b-facts', uploadId: assets[0].uploadId,
      fileID: assets[0].fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(out.code, 'REQUEST_ERROR');
    assert.ok(!JSON.stringify(out).includes(sentinel), '外部 facts 正文不得回传');
    assert.ok(!JSON.stringify(out).includes('synthetic-message'));
    assert.equal(out.facts.reason, null);
    assert.equal(out.facts.cleanup, null);
    assert.equal(out.facts.attemptId, null);
    assert.equal(out.facts.contentBytes, null);
    assert.equal(out.facts.confirmed, null);
    assert.equal(out.facts.url, undefined);
    assert.equal(env.boundaries.writeFinalCalls.length, 0);
  }
  // 完整处理器：产品内部错误的事实按契约保留（合法观测对照）。
  {
    const env = setup(); const ids = await seed(env);
    const assets = await directUpload(env, ids, 'openid-worker', 'req-r2b-internal',
      { type: 'video', count: 1, skipConfirm: true });
    env.boundaries.dropWriteOnce = true;
    const out = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-r2b-internal', uploadId: assets[0].uploadId,
      fileID: assets[0].fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(out.code, 'FINALIZATION_UNCONFIRMED');
    assert.equal(out.facts.primaryFailure, 'FINAL_WRITE_UNKNOWN');
    assert.equal(out.facts.cleanup, 'NOT_ATTEMPTED');
    assert.equal(out.facts.closeUnknown, false);
    assert.match(out.facts.attemptId, /^att_[A-Za-z0-9_-]+$/, '服务端编号形状');
    assert.equal(out.facts.readBack, null);
  }
});

test('R1-c 检测首因与清理事实分列：叠加失败保留首因，纯清理失败以清理为主因', async () => {
  function probeRuntime(options = {}) {
    const binary = Buffer.from('synthetic-fixed-binary');
    let offset = 0;
    const ledger = { kill: 0, unlink: 0, rmdir: 0, spawn: 0 };
    const fsImpl = {
      lstatSync: () => ({ size: binary.length, isFile: () => true, isSymbolicLink: () => false }),
      openSync: () => 7,
      readSync: (fd, out) => { const n = binary.copy(out, 0, offset); offset += n; return n; },
      closeSync() {}, mkdtempSync: () => '/synthetic/owned', writeFileSync() {},
      unlinkSync() { ledger.unlink += 1; if (options.cleanupFails) throw new Error('synthetic unlink'); },
      rmdirSync() { ledger.rmdir += 1; if (options.cleanupFails) throw new Error('synthetic rmdir'); }
    };
    const timers = { rows: [],
      setTimeout(fn, ms) { const row = { fn, ms, active: true }; this.rows.push(row); return row; },
      clearTimeout(row) { if (row) row.active = false; },
      fire(i) { const row = this.rows[i]; if (row && row.active) row.fn(); } };
    const config = { ...require('../cloudfunctions/siteMedia/config'),
      probeBinaryPath: '/synthetic/probe', probeBinaryExpectedSize: binary.length,
      probeBinarySha256: sha256(binary) };
    const good = Buffer.from(JSON.stringify({
      format: { format_name: config.allowedFormatNames[0], duration: '15' },
      streams: [{ codec_type: 'video', duration: '15' }] }));
    const child = new R16Emitter();
    child.stdout = new R16Emitter(); child.stderr = new R16Emitter();
    child.kill = () => { ledger.kill += 1; return true; };
    const spawnImpl = () => {
      ledger.spawn += 1;
      queueMicrotask(() => {
        child.stdout.emit('data', options.tooLarge ? Buffer.alloc(65537) : good);
        if (options.streamError) child.stderr.emit('error', new Error('synthetic stream error'));
        child.emit('close', 0, null);
      });
      return child;
    };
    return { ledger, timers, args: { bytes: Buffer.from('synthetic-input'), config, fsImpl,
      mediaType: 'video',
      cryptoImpl: crypto, osImpl: { tmpdir: () => '/synthetic' }, pathImpl: path.posix,
      spawnImpl, timers } };
  }
  // 良形对照：检测通过、清理确认。
  {
    const rt = probeRuntime();
    const out = await realProbe.detectProbe(rt.args);
    assert.equal(out.verdict, 'pass');
    assert.equal(out.reason, 'OK');
    assert.equal(out.cleanup, 'CONFIRMED');
    assert.equal(out.cleanupFailure, false);
    assert.equal(rt.ledger.kill, 0);
    assert.ok(rt.timers.rows.every(row => !row.active));
  }
  // 纯检测失败（清理成功）：保留检测首因，清理事实为已确认。
  {
    const rt = probeRuntime({ tooLarge: true, streamError: true });
    const out = await realProbe.detectProbe(rt.args);
    assert.equal(out.verdict, 'fail');
    assert.equal(out.reason, 'PROBE_OUTPUT_TOO_LARGE', '首因必须是输出超限');
    assert.equal(out.cleanup, 'CONFIRMED');
    assert.equal(out.cleanupFailure, false);
    assert.equal(out.detectionVerdict, 'fail');
    assert.equal(rt.ledger.kill, 1, '单次终止');
    assert.ok(rt.timers.rows.every(row => !row.active), '计时器清尾');
  }
  // 纯清理失败（检测通过）：清理失败才是主因。
  {
    const rt = probeRuntime({ cleanupFails: true });
    const out = await realProbe.detectProbe(rt.args);
    assert.equal(out.verdict, 'fail');
    assert.equal(out.reason, 'PROBE_CLEANUP_FAILED');
    assert.equal(out.cleanup, 'PARTIAL_UNCONFIRMED');
    assert.equal(out.cleanupFailure, true);
    assert.equal(out.detectionVerdict, 'pass');
  }
  // 叠加失败（输出超限 + 流 error + unlink/rmdir 双失败）：首因保留，清理独立记录。
  {
    const rt = probeRuntime({ tooLarge: true, streamError: true, cleanupFails: true });
    const out = await realProbe.detectProbe(rt.args);
    assert.equal(out.verdict, 'fail');
    assert.equal(out.reason, 'PROBE_OUTPUT_TOO_LARGE', '首因不得被清理失败覆盖');
    assert.equal(out.cleanup, 'PARTIAL_UNCONFIRMED', '清理失败独立记录');
    assert.equal(out.cleanupFailure, true);
    assert.equal(out.detectionVerdict, 'fail');
    assert.equal(rt.ledger.kill, 1);
    assert.ok(rt.timers.rows.every(row => !row.active));
    // 完整固化出口：同一条真实检测结果交产品链路，错误主因与收尾事实都保留，零正式写。
    const env = setup(); const ids = await seed(env);
    const assets = await directUpload(env, ids, 'openid-worker', 'req-r1c-combined',
      { type: 'video', count: 1, skipConfirm: true });
    env.boundaries.detect = async () => out;
    const pipeline = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-r1c-combined', uploadId: assets[0].uploadId,
      fileID: assets[0].fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(pipeline.code, 'PROBE_OUTPUT_TOO_LARGE', '出口保留检测首因');
    assert.equal(pipeline.facts.primaryFailure, 'PROBE_OUTPUT_TOO_LARGE');
    assert.equal(pipeline.facts.cleanup, 'PARTIAL_UNCONFIRMED', '出口保留清理事实');
    assert.equal(env.boundaries.writeFinalCalls.length, 0, '叠加失败禁止正式写');
    assert.equal(mediaAsset(env).finalization || null, null);
  }
  // 纯清理失败交固化出口：主因为清理失败，仍零正式写。
  {
    const rt = probeRuntime({ cleanupFails: true });
    const out = await realProbe.detectProbe(rt.args);
    const env = setup(); const ids = await seed(env);
    const assets = await directUpload(env, ids, 'openid-worker', 'req-r1c-cleanup',
      { type: 'video', count: 1, skipConfirm: true });
    env.boundaries.detect = async () => out;
    const pipeline = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-r1c-cleanup', uploadId: assets[0].uploadId,
      fileID: assets[0].fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(pipeline.code, 'MEDIA_DETECTION_CLEANUP_FAILED');
    assert.equal(pipeline.facts.cleanup, 'PARTIAL_UNCONFIRMED');
    assert.equal(env.boundaries.writeFinalCalls.length, 0);
  }
});

test('R6-c 发送占用独占：两页各持 prepared 交错核对，只允许一份取得发送资格', async () => {
  const env = setup(); const ids = await seed(env);
  // 用「占用发送落盘失败」形成合法的 prepared 起点：磁盘停在确证未发送，零发送。
  const origin = await readyRecordPage(env, ids);
  await fillAndCapture(origin, 'video', 1);
  const originalSet = global.wx.setStorageSync;
  global.wx.setStorageSync = (key, value) => {
    if (key === DRAFT_KEY && (JSON.parse(value).uploads || []).some(row => row.status === 'sending')) {
      throw new Error('synthetic durable write failed');
    }
    return originalSet(key, value);
  };
  await origin.submit(); await wait(60);
  global.wx.setStorageSync = originalSet;
  assert.equal(env.storage.uploadCalls.length, 0, '占用写盘失败零发送');
  const preparedDisk = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(preparedDisk.uploads[0].status, 'prepared', '磁盘停在确证未发送');
  const requestId = preparedDisk.requestId;
  const uploadId = preparedDisk.uploads[0].uploadId;
  const path0 = preparedDisk.uploads[0].cloudPath;
  origin.onUnload();

  // 两个页面各自恢复同一 prepared 原意图（同一作用域、编号与路径）。
  const pageA = await readyRecordPage(env, ids);
  const pageB = await readyRecordPage(env, ids);
  assert.equal(pageA.data.uploads[0].status, 'prepared');
  assert.equal(pageB.data.uploads[0].status, 'prepared');
  assert.equal(pageA.requestId, requestId, '第一页沿用原编号');
  assert.equal(pageB.requestId, requestId, '第二页沿用原编号');
  assert.equal(pageA.data.uploads[0].cloudPath, path0);

  // 只挂起只读核对响应；存储替身照旧接受覆盖写（不靠替身拒绝来避免重复上传），
  // 因此 uploadCalls 是真实调用台账：第二次调用即使会被拒也已记入。
  const originalCall = global.wx.cloud.callFunction;
  const gates = [];
  global.wx.cloud.callFunction = args => {
    if (args.data && args.data.action === 'getSiteMediaUploadResult') {
      return new Promise(resolve => { gates.push(() => resolve(originalCall(args))); });
    }
    return originalCall(args);
  };
  const pendingA = pageA.submit();
  const pendingB = pageB.submit();
  for (let i = 0; i < 80 && gates.length < 2; i++) await wait(5);
  assert.equal(gates.length, 2, '两页各自发起原意图只读核对');
  assert.equal(env.storage.uploadCalls.length, 0, '核对未返回前零发送');

  // 释放第一份核对：第一页取得发送占用并开始上传，上传回包保持挂起。
  const originalUpload = global.wx.cloud.uploadFile;
  let releaseUpload = null; let uploadArrived = null;
  const uploaded = new Promise(resolve => { uploadArrived = resolve; });
  global.wx.cloud.uploadFile = async args => {
    const value = await originalUpload(args);
    uploadArrived();
    await new Promise(resolve => { releaseUpload = resolve; });
    return value;
  };
  gates.shift()(); await uploaded;
  assert.equal(env.storage.uploadCalls.length, 1, '第一页只调用上传一次');
  assert.equal(env.storage.uploadCalls[0].cloudPath, path0, '沿用原路径');
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).uploads[0].status, 'sending',
    '第一页已占用发送');

  // 第一份上传仍挂起时放行第二份核对：第二页不得再次取得发送资格。
  gates.shift()(); await wait(80);
  assert.equal(env.storage.uploadCalls.length, 1, '第二页不得重复调用上传');
  assert.equal(env.storage.uploadCalls[0].cloudPath, path0, '路径不变');
  const inFlight = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(inFlight.uploads[0].uploadId, uploadId, '原上传编号不变');
  assert.equal(inFlight.uploads[0].status, 'sending', '在途占用未被同阶段重写降级');
  assert.notEqual(inFlight.state, 'failed', '不把在途发送说成可修复失败');
  assert.equal(pageB.data.uploads[0].status, 'prepared', '第二页未取得发送资格');
  assert.equal(pageB.completed, false, '第二页不误报完成');
  assert.match(pageB.data.submitError, /核对/);
  assert.equal(pageA.completed, false, '第一页仍在发送中');

  // 释放第一页上传：按原意图完成固化与发布，全流程只产生一次正式写。
  releaseUpload();
  await pendingA; await pendingB;
  global.wx.cloud.callFunction = originalCall;
  global.wx.cloud.uploadFile = originalUpload;
  assert.equal(pageA.completed, true, '取得占用的一页正常完成');
  assert.equal(env.storage.uploadCalls.length, 1, '全流程上传恰一次');
  assert.equal(env.calls.filter(row => row.data.action === 'confirmSiteMediaUpload').length, 1,
    '只确认一次');
  assert.equal(env.boundaries.writeFinalCalls.length, 1, '只固化一次');
  assert.equal(Object.values(env.db.data.site_records || {}).length, 1);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published');
  assert.equal(pageB.completed, false, '第二页始终未完成');
  assert.ok(pageB.data.submitError.length > 0);
});

test('R1-d 进程 exit0 不等于内容通过：内容校验与清理事实独立保留，仍零正式写', async () => {
  function probeRuntime(options = {}) {
    const binary = Buffer.from('synthetic-fixed-binary');
    let offset = 0;
    const ledger = { kill: 0, unlink: 0, rmdir: 0, spawn: 0 };
    const fsImpl = {
      lstatSync: () => ({ size: binary.length, isFile: () => true, isSymbolicLink: () => false }),
      openSync: () => 7,
      readSync: (fd, out) => { const n = binary.copy(out, 0, offset); offset += n; return n; },
      closeSync() {}, mkdtempSync: () => '/synthetic/owned', writeFileSync() {},
      unlinkSync() { ledger.unlink += 1; if (options.cleanupFails) throw new Error('synthetic unlink'); },
      rmdirSync() { ledger.rmdir += 1; if (options.cleanupFails) throw new Error('synthetic rmdir'); }
    };
    const timers = { rows: [],
      setTimeout(fn, ms) { const row = { fn, ms, active: true }; this.rows.push(row); return row; },
      clearTimeout(row) { if (row) row.active = false; },
      fire(i) { const row = this.rows[i]; if (row && row.active) row.fn(); } };
    const config = { ...require('../cloudfunctions/siteMedia/config'),
      probeBinaryPath: '/synthetic/probe', probeBinaryExpectedSize: binary.length,
      probeBinarySha256: sha256(binary) };
    const seconds = options.seconds === undefined ? 15 : options.seconds;
    // 进程层完全成功（exit0、stdout 合法字节块）；内容是否可用只由既有校验判定。
    const stdout = options.raw === undefined
      ? Buffer.from(JSON.stringify({
        format: { format_name: config.allowedFormatNames[0], duration: String(seconds) },
        streams: [{ codec_type: 'video', duration: String(seconds) }] }))
      : Buffer.from(options.raw);
    const child = new R16Emitter();
    child.stdout = new R16Emitter(); child.stderr = new R16Emitter();
    child.kill = () => { ledger.kill += 1; return true; };
    const spawnImpl = () => {
      ledger.spawn += 1;
      queueMicrotask(() => { child.stdout.emit('data', stdout); child.emit('close', 0, null); });
      return child;
    };
    return { ledger, timers, args: { bytes: Buffer.from('synthetic-input'), config, fsImpl,
      mediaType: 'video',
      cryptoImpl: crypto, osImpl: { tmpdir: () => '/synthetic' }, pathImpl: path.posix,
      spawnImpl, timers } };
  }
  // 同一条真实检测结果交固化出口：必须零正式写、不冻结候选。
  async function exitWith(out, tag) {
    const env = setup(); const ids = await seed(env);
    const requestId = `req-r1d-${tag}`;
    const assets = await directUpload(env, ids, 'openid-worker', requestId,
      { type: 'video', count: 1, skipConfirm: true });
    env.boundaries.detect = async () => out;
    const pipeline = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId, uploadId: assets[0].uploadId,
      fileID: assets[0].fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(env.boundaries.writeFinalCalls.length, 0, tag + '：零正式写');
    assert.equal(mediaAsset(env).finalization || null, null, tag + '：不冻结正式候选');
    return pipeline;
  }
  // ① 61 秒 + 清理失败：进程 exit0，但内容校验必须执行并保留超时长首因。
  {
    const rt = probeRuntime({ seconds: 61, cleanupFails: true });
    const out = await realProbe.detectProbe(rt.args);
    assert.equal(out.verdict, 'fail');
    assert.equal(out.reason, 'DURATION_EXCEEDS_60S', '内容超时长不得被清理失败吞掉');
    assert.equal(out.cleanup, 'PARTIAL_UNCONFIRMED');
    assert.equal(out.cleanupFailure, true);
    assert.equal(out.detectionVerdict, 'fail', '未经内容校验不得标 pass');
    assert.equal(out.measured, undefined, '未通过校验不得带出测量值');
    assert.equal(rt.ledger.kill, 0, '正常退出不终止');
    assert.ok(rt.timers.rows.every(row => !row.active), '计时器清尾');
    const pipeline = await exitWith(out, '61s-cleanup');
    assert.equal(pipeline.code, 'DURATION_EXCEEDS_60S', '固化出口保留内容首因');
    assert.equal(pipeline.facts.primaryFailure, 'DURATION_EXCEEDS_60S');
    assert.equal(pipeline.facts.cleanup, 'PARTIAL_UNCONFIRMED', '同时保留清理事实');
  }
  // ② 非法 JSON + 清理失败：同样是内容失败为首因，清理独立记录。
  {
    const rt = probeRuntime({ raw: 'not-json', cleanupFails: true });
    const out = await realProbe.detectProbe(rt.args);
    assert.equal(out.verdict, 'fail');
    assert.equal(out.reason, 'PROBE_OUTPUT_INVALID_JSON');
    assert.equal(out.cleanup, 'PARTIAL_UNCONFIRMED');
    assert.equal(out.cleanupFailure, true);
    assert.equal(out.detectionVerdict, 'fail');
    const pipeline = await exitWith(out, 'invalid-json-cleanup');
    assert.equal(pipeline.code, 'PROBE_OUTPUT_INVALID_JSON');
    assert.equal(pipeline.facts.cleanup, 'PARTIAL_UNCONFIRMED');
  }
  // ③ 合法内容 + 清理失败（对照）：清理失败才是主因，内容判定如实为 pass。
  {
    const rt = probeRuntime({ seconds: 60, cleanupFails: true });
    const out = await realProbe.detectProbe(rt.args);
    assert.equal(out.verdict, 'fail');
    assert.equal(out.reason, 'PROBE_CLEANUP_FAILED');
    assert.equal(out.cleanup, 'PARTIAL_UNCONFIRMED');
    assert.equal(out.cleanupFailure, true);
    assert.equal(out.detectionVerdict, 'pass', '合法内容确实通过校验');
    const pipeline = await exitWith(out, 'legal-cleanup');
    assert.equal(pipeline.code, 'MEDIA_DETECTION_CLEANUP_FAILED');
    assert.equal(pipeline.facts.cleanup, 'PARTIAL_UNCONFIRMED');
  }
  // ④ 纯内容失败（清理成功）：与清理事实无关，60 秒门槛与边界不放宽。
  {
    const rt = probeRuntime({ seconds: 61 });
    const out = await realProbe.detectProbe(rt.args);
    assert.equal(out.verdict, 'fail');
    assert.equal(out.reason, 'DURATION_EXCEEDS_60S');
    assert.equal(out.cleanup, 'CONFIRMED');
    assert.equal(out.cleanupFailure, false);
    assert.equal(out.detectionVerdict, 'fail');
    assert.ok(rt.timers.rows.every(row => !row.active));
    const pipeline = await exitWith(out, '61s-clean');
    assert.equal(pipeline.code, 'DURATION_EXCEEDS_60S');
    assert.equal(pipeline.facts.cleanup, 'CONFIRMED');
  }
});

// ==================== 第23组：现场照片 JPEG 检测本地接线 ====================
// 依据 docs/CodeBuddy任务-现场照片JPEG检测本地接线-20261111.md §3–§5：
// 真实 createMain + 真实 probe（只替 spawn/fs/计时器）→ 真实图片策略 → 真实固化/发布。
// 合成的是「进程输出」这一外部边界，不是判定算法；图片字节本身也是占位，真实 JPEG 解析未执行。
const realProbeModule = require('../cloudfunctions/siteMedia/probe');
const siteMediaModule = require('../cloudfunctions/siteMedia/index.js');
const StrictAppError = require('../cloudfunctions/memberAccess/service').AppError;
const strictCheck = (condition, code, message) => {
  if (!condition) throw new StrictAppError(code, message);
};
const JPEG_W = 3024;
const JPEG_H = 4032;

// 单张 JPEG 的测量输出形状（依官方 image2 + mjpeg + width/height 字段；不含任何时长）。
function jpegShapeOf(options = {}) {
  const given = key => Object.prototype.hasOwnProperty.call(options, key);
  const stream = {
    codec_type: given('codecType') ? options.codecType : 'video',
    codec_name: given('codecName') ? options.codecName : 'mjpeg',
    width: options.width === undefined ? JPEG_W : options.width,
    height: options.height === undefined ? JPEG_H : options.height
  };
  if (options.omitWidth) delete stream.width;
  if (options.omitHeight) delete stream.height;
  const streams = options.streams !== undefined ? options.streams : [stream];
  const format = options.format === null ? null : { format_name: options.format || 'image2' };
  return { format, streams };
}

// 进程/文件/计时器替身：只替换外部边界，内容判定仍由产品 probe 与图片策略执行。
function jpegProbe(options = {}) {
  const ledger = { spawn: 0, unlink: 0, rmdir: 0, kill: 0, wrote: 0, argv: [], opts: null };
  let offset = 0;
  const fsImpl = {
    lstatSync: () => ({ size: PROBE_BINARY.length, isFile: () => true, isSymbolicLink: () => false }),
    openSync: () => 7,
    readSync: (fd, out) => { const n = PROBE_BINARY.copy(out, 0, offset); offset += n; return n; },
    closeSync() {},
    mkdtempSync: () => '/synthetic/owned',
    writeFileSync() { ledger.wrote += 1; },
    unlinkSync() { ledger.unlink += 1; if (options.cleanupFails) throw new Error('synthetic unlink'); },
    rmdirSync() { ledger.rmdir += 1; if (options.cleanupFails) throw new Error('synthetic rmdir'); }
  };
  const timers = {
    rows: [],
    setTimeout(fn, ms) { const row = { fn, ms, active: true }; this.rows.push(row); return row; },
    clearTimeout(row) { if (row) row.active = false; },
    fire(i) { const row = this.rows[i]; if (row && row.active) row.fn(); }
  };
  const stdout = Buffer.from(options.raw === undefined ? JSON.stringify(jpegShapeOf(options))
    : options.raw);
  const child = new R16Emitter();
  child.stdout = new R16Emitter(); child.stderr = new R16Emitter();
  child.kill = () => { ledger.kill += 1; return true; };
  const spawnImpl = (binary, argv, spawnOptions) => {
    ledger.spawn += 1; ledger.argv = [...argv]; ledger.opts = spawnOptions;
    queueMicrotask(() => {
      if (options.noClose) return;                       // 关闭未知：由计时器收尾
      child.stdout.emit('data', stdout);
      child.emit('close', 0, null);
    });
    return child;
  };
  const args = (config, mediaType, bytes) => {
    // 每次检测都重新完整读取合成程序字节，游标不跨次复用。
    offset = 0;
    return {
      bytes: bytes || Buffer.from('synthetic-jpeg-bytes'), mediaType, config,
      cryptoImpl: crypto, fsImpl, osImpl: { tmpdir: () => '/synthetic' },
      pathImpl: path.posix, spawnImpl, timers
    };
  };
  return { ledger, timers, child, args };
}

// 检测配置：合成二进制摘要按 PROBE_BINARY 现算，其余沿用本测试的合成固化配置。
function jpegProbeConfig(env) {
  return { ...env.mediaConfig, probeBinaryPath: '/synthetic/probe',
    probeBinaryExpectedSize: PROBE_BINARY.length, probeBinarySha256: sha256(PROBE_BINARY) };
}

// 把实现边界接到真实 probe：产品只传 bytes/mediaType，参数由产品按类型选择。
function armJpegDetect(env, options = {}) {
  const rt = jpegProbe(options);
  const config = jpegProbeConfig(env);
  env.boundaries.detect = async ({ bytes, mediaType }) =>
    realProbeModule.detectProbe(rt.args(config, mediaType, bytes));
  return { rt, config };
}

// 一张照片的完整 prepare → 临时上传 → siteMedia 窄函数确认真实链。
async function confirmJpeg(env, ids, requestId, index = 0, declaredOverride = null) {
  env.setOpenid('openid-worker');
  const declared = declaredFor('image', declaredOverride || {});
  const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
    projectId: ids.projectId, requestId, declared,
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  const stored = await env.storage.upload({ cloudPath: prepared.cloudPath,
    filePath: `synthetic-${requestId}-${index}`, openid: 'openid-worker', declared });
  const result = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
    projectId: ids.projectId, requestId, uploadId: prepared.uploadId, fileID: stored.fileID,
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  return { prepared, stored, declared, result };
}
function assertNoFormalWrite(env, label) {
  assert.equal(env.boundaries.writeFinalCalls.length, 0, label + '：零正式写');
  assert.equal(finalObjects(env).length, 0, label + '：零正式候选');
  const asset = mediaAsset(env);
  assert.equal(asset.finalization || null, null, label + '：不冻结候选');
}

test('图片正向接线：真实入口→真实 probe 图片参数→固化→发布，测量与同份字节一致', async () => {
  const env = setup(); const ids = await seed(env);
  // 记录「读到的字节」与「送检的字节」是否为同一个 Buffer，证明确实只有一份字节。
  let readBytes = null;
  let detectedBytes = null;
  const originalRead = env.boundaries.readTemp.bind(env.boundaries);
  env.boundaries.readTemp = async args => {
    const value = await originalRead(args);
    readBytes = value.bytes;
    return value;
  };
  const { rt } = armJpegDetect(env);
  const originalDetect = env.boundaries.detect;
  env.boundaries.detect = async args => { detectedBytes = args.bytes; return originalDetect(args); };

  const requestId = 'req-jpeg-forward';
  const first = await confirmJpeg(env, ids, requestId, 0);
  assert.equal(first.result.ok, true, JSON.stringify(first.result));
  assert.equal(first.result.status, 'confirmed');
  const asset = mediaAsset(env);
  // ① 测量：实际容器/编码/宽高逐项保留；图片不产出时长与 videoStreams。
  assert.deepEqual(asset.frozen.detection.measured, {
    mediaType: 'image', format: 'image2', codecName: 'mjpeg',
    width: JPEG_W, height: JPEG_H, pixels: JPEG_W * JPEG_H,
    videoStreams: null, durationSeconds: 0, durationSecondsNote: 'NOT_APPLICABLE' });
  assert.equal(asset.frozen.detection.verdict, 'pass');
  // ② 参数摘要对应图片固定参数，且不等于视频摘要。
  assert.equal(asset.frozen.detection.argsSha256,
    sha256(Buffer.from(env.mediaConfig.imageProbeArgs.join(' '))), '图片参数摘要');
  assert.notEqual(asset.frozen.detection.argsSha256,
    sha256(Buffer.from(env.mediaConfig.probeArgs.join(' '))), '不沿用视频摘要');
  // ③ 进程边界：单次启动、shell:false、参数为图片固定参数 + 本次临时输入。
  assert.equal(rt.ledger.spawn, 1);
  assert.deepEqual(rt.ledger.argv,
    [...env.mediaConfig.imageProbeArgs, '/synthetic/owned/input.bin']);
  assert.equal(rt.ledger.opts.shell, false);
  assert.equal(rt.ledger.opts.env.LANG, 'C');
  assert.equal(rt.ledger.wrote, 1, '临时输入只写一次');
  // ④ 同份字节：读到的 Buffer 就是送检的那一份，正式写与回读摘要一致。
  assert.equal(detectedBytes, readBytes, '检测消费的就是读取返回的同一份字节');
  assert.equal(env.boundaries.writeFinalCalls.length, 1);
  assert.equal(env.boundaries.writeFinalCalls[0].digest, sha256(readBytes));
  assert.equal(asset.frozen.sha256, sha256(readBytes));
  assert.equal(asset.readBack.sha256, asset.frozen.sha256);

  // ⑤ 补足 3 张照片后发布：图片测量随正式候选保留，记录引用同一批候选。
  const others = [await confirmJpeg(env, ids, requestId, 1), await confirmJpeg(env, ids, requestId, 2)];
  for (const item of others) assert.equal(item.result.status, 'confirmed', JSON.stringify(item.result));
  assert.equal(rt.ledger.spawn, 3, '每张照片各启动一次检测');
  const assets = [first, ...others].map(item => ({ uploadId: item.prepared.uploadId,
    fileID: item.stored.fileID, declared: item.declared }));
  const published = await directPublish(env, ids, 'openid-worker', requestId, assets);
  assert.ok(published.recordId, JSON.stringify(published));
  const docs = Object.values(env.db.data.media_assets);
  assert.equal(docs.length, 3);
  assert.ok(docs.every(row => row.finalization && row.finalization.state === 'confirmed' &&
    row.frozen.detection.measured.codecName === 'mjpeg' &&
    row.frozen.detection.measured.width === JPEG_W &&
    row.frozen.detection.measured.durationSecondsNote === 'NOT_APPLICABLE'),
  '发布后仍保留图片测量（不是只在 probe 单测里通过）');
  const record = Object.values(env.db.data.site_records)[0];
  assert.equal(record.media.length, 3);
  assert.equal(env.boundaries.writeFinalCalls.length, 3, '三张各一次正式写');
});

test('图片类型与输入：按 mediaType 选参、未知类型不启动、event 自报无效、非 JPEG 全拒绝', async () => {
  const env = setup(); const ids = await seed(env);
  const config = jpegProbeConfig(env);
  // ① 同一真实 probe：图片与视频各自选择固定参数，摘要互不相同。
  {
    const image = jpegProbe();
    const out = await realProbeModule.detectProbe(image.args(config, 'image'));
    assert.equal(out.verdict, 'pass');
    assert.equal(out.argsSha256, sha256(Buffer.from(config.imageProbeArgs.join(' '))));
    assert.deepEqual(image.ledger.argv, [...config.imageProbeArgs, '/synthetic/owned/input.bin']);
    const video = jpegProbe({ codecName: 'h264' });
    const vout = await realProbeModule.detectProbe(video.args(config, 'video'));
    assert.equal(vout.argsSha256, sha256(Buffer.from(config.probeArgs.join(' '))));
    assert.deepEqual(video.ledger.argv, [...config.probeArgs, '/synthetic/owned/input.bin']);
    assert.notEqual(vout.argsSha256, out.argsSha256);
  }
  // ② 未知类型：启动前拒绝，零进程、零临时文件、无参数摘要。
  {
    const rt = jpegProbe();
    for (const type of ['audio', undefined, '', 'IMAGE']) {
      const out = await realProbeModule.detectProbe(rt.args(config, type));
      assert.equal(out.verdict, 'fail', String(type));
      assert.equal(out.reason, 'MEDIA_TYPE_NOT_SUPPORTED', String(type));
      assert.equal(out.cleanup, 'NOT_APPLICABLE', String(type));
      assert.equal(out.argsSha256, '', String(type) + '：不为未知类型编造摘要');
      assert.equal(out.lifecycle.spawned, false);
    }
    assert.equal(rt.ledger.spawn, 0, '未知类型零进程启动');
    assert.equal(rt.ledger.wrote, 0, '未知类型零临时写入');
    // 同一意图在固化层也必须在启动前停止：把意图类型改成未知值后确认。
    const { rt: rt2 } = armJpegDetect(env);
    env.setOpenid('openid-worker');
    const declared = declaredFor('image');
    const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-jpeg-unknown-type', declared,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    const stored = await env.storage.upload({ cloudPath: prepared.cloudPath,
      filePath: 'synthetic-req-jpeg-unknown-type', openid: 'openid-worker', declared });
    mediaAsset(env).mediaType = 'audio';                 // 合成不一致意图，验证 fail closed
    const again = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-jpeg-unknown-type',
      uploadId: prepared.uploadId, fileID: stored.fileID,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(again.code, 'MEDIA_TYPE_NOT_SUPPORTED');
    assert.equal(rt2.ledger.spawn, 0, '未知类型不启动进程');
    assertNoFormalWrite(env, '未知类型');
  }
  // ③ event 自报命令/参数/格式一律不作权威：confirm 只按数据库意图与固定参数执行。
  {
    const env2 = setup(); const ids2 = await seed(env2);
    const { rt } = armJpegDetect(env2);
    const forged = await env2.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids2.projectId, requestId: 'req-jpeg-forged', uploadId: 'nope',
      command: 'ffmpeg -f image2', format: 'pdf', args: ['-f', 'lavfi'], mediaType: 'image' });
    assert.equal(forged.code, 'EVENT_INPUT_FORBIDDEN');
    assert.equal(rt.ledger.spawn, 0, '自报命令不触发进程');
    // 只带未知键（args/format/mediaType）时被忽略，仍走图片固定参数。
    const one = await confirmJpeg(env2, ids2, 'req-jpeg-ignored', 0);
    assert.equal(one.result.status, 'confirmed');
    assert.deepEqual(rt.ledger.argv, [...env2.mediaConfig.imageProbeArgs, '/synthetic/owned/input.bin']);
  }
  // ④ JPEG 扩展名/声明但实际不是 JPEG：一律拒绝且零正式写。
  for (const [label, options, expected] of [
    ['扩展名 jpg 但实际 H.264', { codecName: 'h264' }, 'IMAGE_CODEC_NOT_ALLOWED'],
    ['PNG 冒充照片', { codecName: 'png' }, 'IMAGE_CODEC_NOT_ALLOWED'],
    ['视频容器冒充照片', { format: 'mov,mp4,m4a,3gp,3g2,mj2' }, 'FORMAT_NOT_ALLOWED']
  ]) {
    const env3 = setup(); const ids3 = await seed(env3);
    armJpegDetect(env3, options);
    const one = await confirmJpeg(env3, ids3, 'req-jpeg-notjpeg', 0);
    assert.equal(one.result.code, expected, label);
    assertNoFormalWrite(env3, label);
  }
  // ⑤ 声明 image/png（旧白名单里存在）也不放行：本轮只接客户端导出的 JPEG。
  {
    const env4 = setup(); const ids4 = await seed(env4);
    const { rt } = armJpegDetect(env4);
    const one = await confirmJpeg(env4, ids4, 'req-jpeg-png-declared', 0,
      { contentType: 'image/png' });
    assert.equal(one.result.code, 'MEDIA_FORMAT_NOT_ALLOWED');
    assertNoFormalWrite(env4, '声明 PNG');
    assert.equal(rt.ledger.spawn, 1, '检测仍执行后才由固化层拒绝');
  }
});

test('图片内容判定：只认 image2+mjpeg+正安全整数宽高，尺寸上限含等号，不要求时长', async () => {
  const env = setup();
  const config = jpegProbeConfig(env);
  const run = async options => {
    const rt = jpegProbe(options);
    const out = await realProbeModule.detectProbe(rt.args(config, 'image'));
    return { out, rt };
  };
  // ① 合法对照：输出里没有任何时长字段，仍通过（图片不套用正时长规则）。
  {
    const { out, rt } = await run({});
    assert.equal(out.verdict, 'pass');
    assert.equal(out.cleanup, 'CONFIRMED');
    assert.deepEqual(out.measured, { mediaType: 'image', format: 'image2', codecName: 'mjpeg',
      width: JPEG_W, height: JPEG_H, pixels: JPEG_W * JPEG_H });
    assert.equal('durationSeconds' in out.measured, false, '不伪造探测出的时长');
    assert.equal(rt.ledger.kill, 0);
    assert.ok(rt.timers.rows.every(row => !row.active));
  }
  // ② 各类拒绝：结构、编码、宽高形态与上限。
  const cases = [
    ['空输出', { raw: '   ' }, 'PROBE_OUTPUT_EMPTY'],
    ['畸形 JSON', { raw: 'not-json' }, 'PROBE_OUTPUT_INVALID_JSON'],
    ['不是对象', { raw: '[]' }, 'PROBE_OUTPUT_INVALID_JSON'],
    ['缺格式段', { format: null }, 'FORMAT_MISSING'],
    ['格式不是 image2', { format: 'jpeg_pipe' }, 'FORMAT_NOT_ALLOWED'],
    ['无流', { streams: [] }, 'IMAGE_STREAM_INVALID'],
    ['两条流', { streams: [{ codec_type: 'video', codec_name: 'mjpeg', width: 10, height: 10 },
      { codec_type: 'video', codec_name: 'mjpeg', width: 10, height: 10 }] }, 'IMAGE_STREAM_INVALID'],
    ['流类型非 video', { codecType: 'audio' }, 'IMAGE_STREAM_INVALID'],
    ['编码非 mjpeg', { codecName: 'png' }, 'IMAGE_CODEC_NOT_ALLOWED'],
    ['编码缺失', { codecName: null }, 'IMAGE_CODEC_NOT_ALLOWED'],
    ['宽为 0', { width: 0 }, 'IMAGE_DIMENSIONS_INVALID'],
    ['宽为负数', { width: -1 }, 'IMAGE_DIMENSIONS_INVALID'],
    ['宽为小数', { width: 1.5 }, 'IMAGE_DIMENSIONS_INVALID'],
    ['宽超安全整数', { width: 1e20 }, 'IMAGE_DIMENSIONS_INVALID'],
    ['宽为字符串', { width: '3024' }, 'IMAGE_DIMENSIONS_INVALID'],
    ['缺宽字段', { omitWidth: true }, 'IMAGE_DIMENSIONS_INVALID'],
    ['缺高字段', { omitHeight: true }, 'IMAGE_DIMENSIONS_INVALID'],
    ['单边 8193', { width: 8193 }, 'IMAGE_DIMENSION_EXCEEDS_LIMIT'],
    ['高 8193', { height: 8193 }, 'IMAGE_DIMENSION_EXCEEDS_LIMIT'],
    ['总像素超限', { width: 8192, height: 3907 }, 'IMAGE_PIXELS_EXCEED_LIMIT']
  ];
  for (const [label, options, expected] of cases) {
    const { out, rt } = await run(options);
    assert.equal(out.verdict, 'fail', label);
    assert.equal(out.reason, expected, label);
    assert.equal(out.cleanup, 'CONFIRMED', label + '：内容失败不改变清理事实');
    assert.equal(out.measured, undefined, label + '：未通过不得带出测量值');
    assert.equal(rt.ledger.spawn, 1, label + '：进程确实启动过');
    assert.ok(rt.timers.rows.every(row => !row.active), label + '：计时器清尾');
  }
  // ③ 等号边界通过：单边正好 8192 且总像素不超过 32,000,000。
  {
    const { out } = await run({ width: 8192, height: 3906 });
    assert.equal(out.verdict, 'pass');
    assert.equal(out.measured.pixels, 31_997_952);
    assert.equal(out.measured.width, 8192);
  }
  // ④ 固化层独立复核：绕过 probe 直接给不合格测量，仍然零正式写。
  for (const [label, measured, expected] of [
    ['固化层单边超限', { mediaType: 'image', format: 'image2', codecName: 'mjpeg',
      width: 8193, height: 1080, pixels: 8193 * 1080 }, 'IMAGE_DIMENSION_EXCEEDS_LIMIT'],
    ['固化层编码不符', { mediaType: 'image', format: 'image2', codecName: 'png',
      width: 100, height: 100, pixels: 10000 }, 'MEDIA_FORMAT_NOT_ALLOWED']
  ]) {
    const env2 = setup(); const ids2 = await seed(env2);
    const argsSha256 = sha256(Buffer.from(env2.mediaConfig.imageProbeArgs.join(' ')));
    env2.boundaries.detect = async () => ({ verdict: 'pass', cleanup: 'CONFIRMED',
      toolSha256: env2.mediaConfig.probeBinarySha256, argsSha256, measured });
    const one = await confirmJpeg(env2, ids2, 'req-jpeg-persist-check', 0);
    assert.equal(one.result.code, expected, label);
    assertNoFormalWrite(env2, label);
  }
});

test('图片生命周期：内容失败保留首因、清理失败不通过、关闭未知不清理，均零正式写', async () => {
  const baseConfig = jpegProbeConfig(setup());
  async function pipelineWith(out, tag) {
    const env = setup(); const ids = await seed(env);
    env.boundaries.detect = async () => out;
    const one = await confirmJpeg(env, ids, 'req-jpeg-life-' + tag, 0);
    assertNoFormalWrite(env, tag);
    return one;
  }
  // ① 内容失败 + 清理失败：保留内容首因，清理事实独立记录。
  {
    const rt = jpegProbe({ codecName: 'png', cleanupFails: true });
    const out = await realProbeModule.detectProbe(rt.args(baseConfig, 'image'));
    assert.equal(out.verdict, 'fail');
    assert.equal(out.reason, 'IMAGE_CODEC_NOT_ALLOWED', '首因不得被清理失败覆盖');
    assert.equal(out.cleanup, 'PARTIAL_UNCONFIRMED');
    assert.equal(out.cleanupFailure, true);
    const one = await pipelineWith(out, 'content-cleanup');
    assert.equal(one.result.code, 'IMAGE_CODEC_NOT_ALLOWED');
    assert.equal(one.result.facts.primaryFailure, 'IMAGE_CODEC_NOT_ALLOWED');
    assert.equal(one.result.facts.cleanup, 'PARTIAL_UNCONFIRMED');
  }
  // ② 合法内容 + 清理失败：清理失败才是主因，仍不通过。
  {
    const env = setup();
    const rt = jpegProbe({ cleanupFails: true });
    const out = await realProbeModule.detectProbe(rt.args(jpegProbeConfig(env), 'image'));
    assert.equal(out.reason, 'PROBE_CLEANUP_FAILED');
    assert.equal(out.detectionVerdict, 'pass');
    const one = await pipelineWith(out, 'cleanup-only');
    assert.equal(one.result.code, 'MEDIA_DETECTION_CLEANUP_FAILED');
    assert.equal(one.result.facts.cleanup, 'PARTIAL_UNCONFIRMED');
  }
  // ③ 关闭未知：不提前清理临时输入，保持未决、零正式写。
  {
    const env = setup();
    const rt = jpegProbe({ noClose: true });
    const pending = realProbeModule.detectProbe(rt.args(jpegProbeConfig(env), 'image'));
    // 主计时器到点 → 单次终止 → 有界 close 等待到点 → unknown。
    for (let i = 0; i < 20 && rt.timers.rows.length === 0; i++) await wait(1);
    rt.timers.fire(0);
    for (let i = 0; i < 20 && rt.timers.rows.length < 2; i++) await wait(1);
    rt.timers.fire(1);
    const out = await pending;
    assert.equal(out.verdict, 'unknown');
    assert.equal(out.cleanup, 'NOT_ATTEMPTED_CLOSE_UNKNOWN');
    assert.equal(out.closeUnknown, true);
    assert.equal(rt.ledger.kill, 1, '单次终止');
    assert.equal(rt.ledger.unlink, 0, '关闭未知不清理临时输入');
    assert.equal(rt.ledger.rmdir, 0);
    const one = await pipelineWith(out, 'close-unknown');
    assert.equal(one.result.code, 'MEDIA_DETECTION_CLOSE_UNKNOWN');
    assert.equal(one.result.facts.cleanup, 'NOT_ATTEMPTED_CLOSE_UNKNOWN');
    assert.equal(one.result.facts.closeUnknown, true);
  }
  // ④ 检测程序摘要不符：图片入口同样先核对固定程序。
  {
    const env = setup();
    const rt = jpegProbe();
    const tampered = { ...jpegProbeConfig(env), probeBinarySha256: 'f'.repeat(64) };
    const out = await realProbeModule.detectProbe(rt.args(tampered, 'image'));
    assert.equal(out.reason, 'BINARY_DIGEST_MISMATCH');
    assert.equal(rt.ledger.spawn, 0, '摘要不符不启动进程');
    const one = await pipelineWith(out, 'tool-mismatch');
    assert.equal(one.result.code, 'BINARY_DIGEST_MISMATCH');
  }
});

test('图片业务保护：同号恢复不重复写、平台缺证仍阻断、视频 60/61 不退化', async () => {
  // ① 同号只读恢复：已确认的图片不重复写、不改台账。
  {
    const env = setup(); const ids = await seed(env);
    const { rt } = armJpegDetect(env);
    const one = await confirmJpeg(env, ids, 'req-jpeg-resume', 0);
    assert.equal(one.result.status, 'confirmed');
    const writes = env.boundaries.writeFinalCalls.length;
    const snapshot = JSON.stringify(mediaAsset(env));
    const resumed = await env.siteMediaHandler({ action: 'getSiteMediaUploadResult',
      projectId: ids.projectId, requestId: 'req-jpeg-resume', uploadId: one.prepared.uploadId });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.readOnly, true);
    assert.equal(resumed.dbPatched, false);
    assert.equal(resumed.status, 'confirmed');
    const repeated = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-jpeg-resume', uploadId: one.prepared.uploadId,
      fileID: one.stored.fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(repeated.ok, true);
    assert.equal(repeated.reused, true);
    assert.equal(env.boundaries.writeFinalCalls.length, writes, '同号不重复正式写');
    assert.equal(rt.ledger.spawn, 1, '同号不重复检测');
    assert.equal(JSON.stringify(mediaAsset(env)), snapshot, '实体事实不变');
  }
  // ② 平台图片参数依据仍缺证：真实配置不变，图片入口继续阻断；视频不受该缺项影响。
  {
    const realConfig = require('../cloudfunctions/siteMedia/config');
    assert.equal(realConfig.platform.imageParamsVerified, false, '真实配置仍为 false');
    assert.equal(realConfig.enabled, false);
    const closed = await siteMediaModule.main({ action: 'confirmSiteMediaUpload', uploadId: 'x' });
    assert.equal(closed.code, 'ENTRY_DISABLED');
    const env = setup(); const ids = await seed(env);
    const strictConfig = { ...env.mediaConfig,
      platform: { ...env.mediaConfig.platform, imageParamsVerified: false } };
    let counter = 0;
    const strictHandler = siteMediaModule.createMain(() => ({
      db: env.db, boundaries: env.boundaries,
      getWXContext: () => ({ APPID, OPENID: 'openid-worker', ENV: TARGET_ENV }),
      now: () => NOW, nextId: prefix => `${prefix}_strict_${++counter}`,
      setField: sdkSetField, AppError: StrictAppError, check: strictCheck
    }), () => strictConfig);
    armJpegDetect(env);
    env.setOpenid('openid-worker');
    const declared = declaredFor('image');
    const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-jpeg-gated', declared,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    const stored = await env.storage.upload({ cloudPath: prepared.cloudPath,
      filePath: 'synthetic-req-jpeg-gated', openid: 'openid-worker', declared });
    const blocked = await strictHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-jpeg-gated', uploadId: prepared.uploadId,
      fileID: stored.fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(blocked.code, 'IMAGE_FORMAT_NOT_VERIFIED');
    assertNoFormalWrite(env, '图片参数缺证');
    // 同一份严格配置下视频仍可固化：图片缺项不牵连视频。
    const videoRaw = JSON.stringify({ format: { format_name: env.mediaConfig.allowedFormatNames[0],
      duration: '15' }, streams: [{ codec_type: 'video', duration: '15' }] });
    armJpegDetect(env, { raw: videoRaw });
    const videoDeclared = declaredFor('video', { durationSeconds: 15 });
    const videoPrepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
      projectId: ids.projectId, requestId: 'req-video-unaffected', declared: videoDeclared,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    const videoStored = await env.storage.upload({ cloudPath: videoPrepared.cloudPath,
      filePath: 'synthetic-req-video-unaffected', openid: 'openid-worker', declared: videoDeclared });
    const video = await strictHandler({ action: 'confirmSiteMediaUpload',
      projectId: ids.projectId, requestId: 'req-video-unaffected',
      uploadId: videoPrepared.uploadId, fileID: videoStored.fileID,
      scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
    assert.equal(video.ok, true, JSON.stringify(video));
    assert.equal(video.status, 'confirmed', '视频不受图片参数缺项阻断');
  }
  // ③ 视频 60/61 边界不退化：图片接线不改视频规则。
  {
    const env = setup();
    const config = jpegProbeConfig(env);
    const videoShape = seconds => JSON.stringify({ format: { format_name: config.allowedFormatNames[0],
      duration: String(seconds) }, streams: [{ codec_type: 'video', duration: String(seconds) }] });
    const sixty = jpegProbe({ raw: videoShape(60) });
    const okOut = await realProbeModule.detectProbe(sixty.args(config, 'video'));
    assert.equal(okOut.verdict, 'pass');
    assert.equal(okOut.measured.durationSeconds, 60);
    assert.equal(okOut.argsSha256, sha256(Buffer.from(config.probeArgs.join(' '))));
    const sixtyOne = jpegProbe({ raw: videoShape(61) });
    const badOut = await realProbeModule.detectProbe(sixtyOne.args(config, 'video'));
    assert.equal(badOut.verdict, 'fail');
    assert.equal(badOut.reason, 'DURATION_EXCEEDS_60S');
    // 同一张照片形状若被当成视频（无时长）必须拒绝，反之亦然（不串用规则）。
    const imageAsVideo = jpegProbe();
    const crossed = await realProbeModule.detectProbe(imageAsVideo.args(config, 'video'));
    assert.equal(crossed.verdict, 'fail');
    assert.equal(crossed.reason, 'FORMAT_NOT_ALLOWED', '图片形状走视频参数被容器白名单拒绝');
  }
});

// ==================== 取链入口：同记录在途占用与逐张作用域守卫（R1/R2） ====================
// 只延迟/观测平台响应到达页面的时刻：真实 Page、真实 site-record-client 与真实服务端链路不变。

function gateMediaResponses() {
  const original = global.wx.cloud.callFunction;
  const queue = [];
  const stats = { attempts: 0 };
  global.wx.cloud.callFunction = async args => {
    if (args && args.data && args.data.action === 'getSiteRecordMediaAccess') {
      stats.attempts += 1;
      const gate = queue.shift();
      if (gate) {
        const outcome = await gate;
        if (outcome && outcome.fail) throw outcome.fail;
      }
    }
    return original(args);
  };
  return {
    stats,
    arm() {
      let open;
      const promise = new Promise(resolve => { open = resolve; });
      queue.push(promise);
      return open;
    },
    restore() { global.wx.cloud.callFunction = original; }
  };
}

const mediaCalls = caller => caller.calls.filter(row => row.data && row.data.action === 'getSiteRecordMediaAccess');
const mediaEvent = recordId => ({ currentTarget: { dataset: { record: recordId } } });

async function siteProjectPage(caller, ids) {
  caller.setOpenid('openid-manager');
  const page = loadPage('project/project.js');
  page.onLoad({ id: ids.projectId, mode: 'site' });
  page.onShow();
  await wait();
  return page;
}

async function publishWithImages(caller, ids, requestId) {
  const assets = await directUpload(caller, ids, 'openid-worker', requestId);
  return directPublish(caller, ids, 'openid-worker', requestId, assets);
}

test('R1 取链入口：单击三张恰三次真实 client 调用，看图不新增取链', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const published = await publishWithImages(env, ids, 'req-r1-single');
  const page = await siteProjectPage(env, ids);
  assert.equal(page.data.siteRecords.length, 1);
  const before = mediaCalls(env).length;
  await page.loadMedia(mediaEvent(published.recordId));
  await wait(40);
  assert.equal(mediaCalls(env).length - before, 3, '三张影像各取一次授权');
  assert.equal(env.storage.tempCalls.length, 3);
  const record = page.data.siteRecords.find(item => item.id === published.recordId);
  assert.equal(record.mediaRows.length, 3);
  assert.equal(record.mediaLoading, false, '完成后按钮恢复可用');
  assert.ok(record.mediaRows.every(row => row.url.startsWith('https://synthetic-private.local/')));
  // 看图只使用已取到的链接，不追加取链。
  page.previewSiteMedia({ currentTarget: { dataset: { record: published.recordId, url: record.mediaRows[0].url } } });
  const preview = env.ui.filter(row => row.type === 'preview').pop();
  assert.equal(preview.urls.length, 3);
  await wait(10);
  assert.equal(mediaCalls(env).length - before, 3, '预览不新增取链');
});

test('R1 同记录在途时连续五次入口只发首请求，总计仍三次', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const published = await publishWithImages(env, ids, 'req-r1-inflight');
  const page = await siteProjectPage(env, ids);
  const gate = gateMediaResponses();
  try {
    const open = gate.arm();
    const event = mediaEvent(published.recordId);
    const first = page.loadMedia(event);
    await wait(10);
    assert.equal(gate.stats.attempts, 1, '首请求挂起');
    assert.equal(page.data.siteRecords[0].mediaLoading, true, '等待期间按钮显示等待并禁用');
    // 直接调用方法（不依赖按钮禁用）同样被同步占用拦住。
    for (let i = 0; i < 4; i += 1) await page.loadMedia(event);
    assert.equal(gate.stats.attempts, 1, '连续触发零新增请求');
    assert.equal(mediaCalls(env).length, 0, '挂起期间尚未到达服务端');
    open();
    await first;
    await wait(20);
    assert.equal(gate.stats.attempts, 3, '总计仍为三次');
    assert.equal(env.storage.tempCalls.length, 3);
    const record = page.data.siteRecords.find(item => item.id === published.recordId);
    assert.equal(record.mediaRows.length, 3);
    assert.equal(record.mediaLoading, false);
  } finally { gate.restore(); }
});

test('R1 不同记录互不串忙；成功后再次点击重新经服务端授权', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const firstRecord = await publishWithImages(env, ids, 'req-r1-two-a');
  const secondRecord = await publishWithImages(env, ids, 'req-r1-two-b');
  const page = await siteProjectPage(env, ids);
  assert.equal(page.data.siteRecords.length, 2);
  const gate = gateMediaResponses();
  try {
    const open = gate.arm();
    const pendingFirst = page.loadMedia(mediaEvent(firstRecord.recordId));
    await wait(10);
    // 另一条记录不受第一条记录在途影响。
    await page.loadMedia(mediaEvent(secondRecord.recordId));
    await wait(20);
    const a = page.data.siteRecords.find(item => item.id === firstRecord.recordId);
    const b = page.data.siteRecords.find(item => item.id === secondRecord.recordId);
    assert.equal(a.mediaLoading, true, '第一条仍在等待');
    assert.equal(b.mediaLoading, false);
    assert.equal(b.mediaRows.length, 3, '第二条正常完成');
    open();
    await pendingFirst;
    await wait(20);
    const aDone = page.data.siteRecords.find(item => item.id === firstRecord.recordId);
    assert.equal(aDone.mediaRows.length, 3);
    assert.equal(aDone.mediaLoading, false);
    // 成功后再次人工点击：仍重新经服务端授权，不因忙状态永久锁死。
    const before = mediaCalls(env).length;
    await page.loadMedia(mediaEvent(secondRecord.recordId));
    await wait(20);
    assert.equal(mediaCalls(env).length - before, 3, '再次点击重新授权三次');
  } finally { gate.restore(); }
});

test('R2 首张挂起后离页：迟到成功不续发、不写旧页面', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const published = await publishWithImages(env, ids, 'req-r2-unload');
  const page = await siteProjectPage(env, ids);
  let setDataCalls = 0;
  const rawSetData = page.setData.bind(page);
  page.setData = values => { setDataCalls += 1; rawSetData(values); };
  const gate = gateMediaResponses();
  try {
    const open = gate.arm();
    const pending = page.loadMedia(mediaEvent(published.recordId));
    await wait(10);
    assert.equal(gate.stats.attempts, 1);
    const before = setDataCalls;
    page.onUnload();
    open();
    await pending;
    await wait(20);
    assert.equal(gate.stats.attempts, 1, '已发请求如实记一次，不再续发');
    assert.equal(env.storage.tempCalls.length, 1);
    assert.equal(setDataCalls, before, '离页后零 setData');
    assert.equal((page.data.siteRecords[0].mediaRows || []).length, 0);
  } finally { gate.restore(); }
});

test('R2 首张挂起后刷新（世代变化）：迟到结果不续发也不污染新页面', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const published = await publishWithImages(env, ids, 'req-r2-refresh');
  const page = await siteProjectPage(env, ids);
  const gate = gateMediaResponses();
  try {
    const open = gate.arm();
    const pending = page.loadMedia(mediaEvent(published.recordId));
    await wait(10);
    assert.equal(gate.stats.attempts, 1);
    page.refresh();
    await wait(40);
    assert.equal(page.data.siteRecords.length, 1);
    assert.equal(page.data.siteRecords[0].mediaLoading, undefined, '新一代不留旧忙标记');
    open();
    await pending;
    await wait(20);
    assert.equal(gate.stats.attempts, 1, '失效后不再续发第 2、3 张');
    assert.equal(env.storage.tempCalls.length, 1);
    assert.equal((page.data.siteRecords[0].mediaRows || []).length, 0, '新页面不被污染');
    assert.equal(page.data.siteRecordsEnabled, true);
  } finally { gate.restore(); }
});

test('R2 首张挂起后项目变化：迟到结果不写旧作用域', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const published = await publishWithImages(env, ids, 'req-r2-project');
  const page = await siteProjectPage(env, ids);
  const gate = gateMediaResponses();
  try {
    const open = gate.arm();
    const pending = page.loadMedia(mediaEvent(published.recordId));
    await wait(10);
    page.projectId = 'p_other_synthetic';
    open();
    await pending;
    await wait(20);
    assert.equal(gate.stats.attempts, 1, '换项目后不续发');
    assert.equal((page.data.siteRecords[0].mediaRows || []).length, 0);
    assert.equal(page.data.recordMediaNotice, '');
  } finally { gate.restore(); }
});

test('R2 旧任务收尾不解除新任务的忙状态', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const published = await publishWithImages(env, ids, 'req-r2-reclaim');
  const page = await siteProjectPage(env, ids);
  const gate = gateMediaResponses();
  try {
    const openStale = gate.arm();
    const stale = page.loadMedia(mediaEvent(published.recordId));
    await wait(10);
    assert.equal(gate.stats.attempts, 1);
    page.refresh();
    await wait(40);
    // 新一代对同一记录重新占用。
    const openCurrent = gate.arm();
    const current = page.loadMedia(mediaEvent(published.recordId));
    await wait(10);
    assert.equal(page.data.siteRecords[0].mediaLoading, true, '新任务占用中');
    assert.equal(gate.stats.attempts, 2, '新一代对同一记录重新发起一次');
    // 旧任务先返回：不得解除新任务的占用，也不写新页面。
    openStale();
    await stale;
    await wait(20);
    assert.equal(page.data.siteRecords[0].mediaLoading, true, '旧任务收尾后新任务仍占用');
    assert.equal(page.data.siteRecords[0].mediaRows.length, 0);
    await page.loadMedia(mediaEvent(published.recordId));
    assert.equal(gate.stats.attempts, 2, '新任务在途时重复触发零新增');
    openCurrent();
    await current;
    await wait(20);
    assert.equal(gate.stats.attempts, 4, '旧任务 1 次 + 新任务 3 次');
    assert.equal(page.data.siteRecords[0].mediaRows.length, 3);
    assert.equal(page.data.siteRecords[0].mediaLoading, false);
  } finally { gate.restore(); }
});

test('R2 有效页取链网络失败不自动重试，用户可再次主动授权', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const published = await publishWithImages(env, ids, 'req-r2-network');
  const page = await siteProjectPage(env, ids);
  const original = global.wx.cloud.callFunction;
  let attempts = 0;
  let failOnce = true;
  global.wx.cloud.callFunction = async args => {
    if (args && args.data && args.data.action === 'getSiteRecordMediaAccess') {
      attempts += 1;
      if (failOnce) {
        failOnce = false;
        throw Object.assign(new Error('request timeout'), { code: 'TIMEOUT' });
      }
    }
    return original(args);
  };
  try {
    await page.loadMedia(mediaEvent(published.recordId));
    await wait(20);
    assert.equal(attempts, 1, '失败后不自动重试');
    assert.equal(mediaCalls(env).length, 0, '传输失败未到达服务端');
    assert.match(page.data.error, /timeout/);
    assert.equal(page.data.siteRecords[0].mediaRows.length, 0);
    assert.equal(page.data.siteRecords[0].mediaLoading, false, '失败后按钮恢复可用');
    // 用户再次主动点击：重新授权三次并成功。
    await page.loadMedia(mediaEvent(published.recordId));
    await wait(20);
    assert.equal(attempts, 4);
    assert.equal(mediaCalls(env).length, 3);
    assert.equal(page.data.siteRecords[0].mediaRows.length, 3);
  } finally { global.wx.cloud.callFunction = original; }
});

test('R2 末张返回时已离页：迟到成功不写入页面', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const published = await publishWithImages(env, ids, 'req-r2-last');
  const page = await siteProjectPage(env, ids);
  let setDataCalls = 0;
  const rawSetData = page.setData.bind(page);
  page.setData = values => { setDataCalls += 1; rawSetData(values); };
  const gate = gateMediaResponses();
  try {
    gate.arm()();   // 第 1 张立即放行
    gate.arm()();   // 第 2 张立即放行
    const openLast = gate.arm();
    const pending = page.loadMedia(mediaEvent(published.recordId));
    await wait(20);
    assert.equal(gate.stats.attempts, 3, '前两张已完成，第三张挂起');
    const before = setDataCalls;
    page.onUnload();
    openLast();
    await pending;
    await wait(20);
    assert.equal(gate.stats.attempts, 3, '末张返回后不再续发');
    assert.equal(setDataCalls, before, '离页后零 setData');
    assert.equal((page.data.siteRecords[0].mediaRows || []).length, 0, '末张迟到不写入');
  } finally { gate.restore(); }
});

test('R2 首张迟到拒绝：离页与刷新后都不写页面、不续发', async () => {
  // 一、离页后拒绝：不再写页面，也不追加第 2、3 次请求。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const published = await publishWithImages(env, ids, 'req-r2-reject-unload');
    const page = await siteProjectPage(env, ids);
    let setDataCalls = 0;
    const rawSetData = page.setData.bind(page);
    page.setData = values => { setDataCalls += 1; rawSetData(values); };
    const gate = gateMediaResponses();
    try {
      const open = gate.arm();
      const pending = page.loadMedia(mediaEvent(published.recordId));
      await wait(10);
      assert.equal(gate.stats.attempts, 1);
      const before = setDataCalls;
      page.onUnload();
      open({ fail: Object.assign(new Error('request timeout'), { code: 'TIMEOUT' }) });
      await pending;
      await wait(20);
      assert.equal(gate.stats.attempts, 1, '离页后不续发');
      assert.equal(setDataCalls, before, '离页后零 setData');
      assert.equal((page.data.siteRecords[0].mediaRows || []).length, 0);
    } finally { gate.restore(); }
  }
  // 二、刷新后拒绝：新页面保持自身状态，不被旧任务的错误污染。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const published = await publishWithImages(env, ids, 'req-r2-reject-refresh');
    const page = await siteProjectPage(env, ids);
    const gate = gateMediaResponses();
    try {
      const open = gate.arm();
      const pending = page.loadMedia(mediaEvent(published.recordId));
      await wait(10);
      page.refresh();
      await wait(40);
      assert.equal(page.data.error, '');
      open({ fail: Object.assign(new Error('request timeout'), { code: 'TIMEOUT' }) });
      await pending;
      await wait(20);
      assert.equal(gate.stats.attempts, 1, '失效后不续发');
      assert.equal(page.data.error, '', '旧任务错误不写新页面');
      assert.equal(page.data.siteRecords.length, 1);
      assert.equal(page.data.siteRecordsEnabled, true);
      assert.equal((page.data.siteRecords[0].mediaRows || []).length, 0);
    } finally { gate.restore(); }
  }
});

// ==================== 看图返回保留缩略图（R3） ====================
// 只延迟/改写平台响应到达页面的时刻与形状：真实 Page、真实 site-record-client 与真实服务端链路不变。
// 「返回」用真实生命周期 onShow 表达；「看图」用真实 previewSiteMedia 表达。

const previewEventOf = (recordId, url) => ({ currentTarget: { dataset: { record: recordId, url } } });
const previewRows = env => env.ui.filter(row => row.type === 'preview');
const actionCalls = (env, action) => env.calls.filter(row => row.data && row.data.action === action);

function gateActions(actions) {
  const original = global.wx.cloud.callFunction;
  const queue = [];
  const stats = { attempts: 0 };
  global.wx.cloud.callFunction = async args => {
    const action = args && args.data ? args.data.action : '';
    if (actions.includes(action)) {
      stats.attempts += 1;
      const gate = queue.shift();
      if (gate) {
        const outcome = await gate;
        if (outcome && outcome.fail) throw outcome.fail;
      }
    }
    return original(args);
  };
  return {
    stats,
    arm() {
      let open;
      const promise = new Promise(resolve => { open = resolve; });
      queue.push(promise);
      return open;
    },
    restore() { global.wx.cloud.callFunction = original; }
  };
}

// 只改写指定动作的响应形状（外部边界），不改服务端与页面判定算法。
function rewriteAction(action, mutate) {
  const original = global.wx.cloud.callFunction;
  global.wx.cloud.callFunction = async args => {
    const res = await original(args);
    if (!args || !args.data || args.data.action !== action) return res;
    const copy = { ...res, result: clone(res.result) };
    const out = mutate(copy.result);
    if (out !== undefined) copy.result = out;
    return copy;
  };
  return () => { global.wx.cloud.callFunction = original; };
}

// 原生预览替身：只记录调用参数，由用例决定何时触发 fail 回调（模拟真机回调先后）。
function stubPreview() {
  const original = global.wx.previewImage;
  const calls = [];
  global.wx.previewImage = args => { calls.push(args); };
  return { calls, restore() { global.wx.previewImage = original; } };
}

async function openedRecordPage(env, ids, requestId) {
  const published = await publishWithImages(env, ids, requestId);
  const page = await siteProjectPage(env, ids);
  await page.loadMedia(mediaEvent(published.recordId));
  await wait(20);
  assert.equal(page.data.siteRecords[0].mediaRows.length, 3, '前置：三张影像已取得');
  return { page, published };
}

test('R3 正常返回：核对期间旧影像不可打开，通过后恢复三张原缩略图且零新增取链', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const { page, published } = await openedRecordPage(env, ids, 'req-r3-normal');
  const before = mediaCalls(env).length;
  const beforeTemp = env.storage.tempCalls.length;
  const urlsBefore = page.data.siteRecords[0].mediaRows.map(row => row.url);
  assert.equal(before, 3);

  page.previewSiteMedia(previewEventOf(published.recordId, urlsBefore[0]));
  assert.equal(previewRows(env).length, 1, '看图只使用本页已取得的链接');
  assert.equal(previewRows(env)[0].urls.length, 3);

  const gate = gateActions(['getSiteRecordContext', 'listSiteRecords']);
  try {
    const openCtx = gate.arm();
    const openList = gate.arm();
    page.onShow();                       // 模拟从全屏看图返回
    await wait(10);
    assert.equal(page.data.mediaRestorePending, true, '核对期间页面处于核对状态');
    assert.equal(page.data.siteRecords.length, 0, '核对期间不展示旧影像');
    // 核对期间直接调用方法也不能打开旧影像或新取链。
    page.previewSiteMedia(previewEventOf(published.recordId, urlsBefore[0]));
    await page.loadMedia(mediaEvent(published.recordId));
    assert.equal(previewRows(env).length, 1, '核对期间旧影像不可打开');
    assert.equal(mediaCalls(env).length, before, '核对期间零新增取链');
    assert.equal(gate.stats.attempts, 2, '返回核对仍读取上下文与列表各一次');
    openCtx(); openList();
    await wait(60);
  } finally { gate.restore(); }

  const record = page.data.siteRecords.find(item => item.id === published.recordId);
  assert.equal(record.mediaRows.length, 3, '复核通过后恢复三张缩略图');
  assert.deepEqual(record.mediaRows.map(row => row.url), urlsBefore, '恢复的是本页原链接，不是新链接');
  assert.equal(mediaCalls(env).length, before, '恢复缩略图零新增取链');
  assert.equal(env.storage.tempCalls.length, beforeTemp, '服务端零新增临时链接');
  assert.equal(page.data.mediaRestorePending, false);
  assert.match(page.data.recordMediaNotice, /已下载副本/, '沿用原到期与撤权说明');
  assert.ok(!page.data.recordMediaNotice.includes('续期'), '不宣称链接已续期');
  assert.equal(page.data.siteRecordsEnabled, true);

  // 恢复后再次打开原照片：只复用已有结果，不追加授权。
  page.previewSiteMedia(previewEventOf(published.recordId, urlsBefore[0]));
  assert.equal(previewRows(env).length, 2);
  assert.equal(mediaCalls(env).length, before, '打开已有照片不自动取链');
  assert.equal(env.drafts.size, 0, '不写入任何本机持久键');
});

test('R3 返回时失权或网络失败：不恢复旧URL，也不追加取链', async () => {
  // 一、移出成员后返回：确定失权，清空展示与权限。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const { page, published } = await openedRecordPage(env, ids, 'req-r3-lost');
    const before = mediaCalls(env).length;
    page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
    env.db.data.project_members[memberRow(env, ids.managerUserId)].status = 'left';
    page.onShow();
    await wait(60);
    assert.equal(page.data.siteRecordsEnabled, false);
    assert.equal(page.data.siteRecords.length, 0);
    assert.equal(page.data.project, null);
    assert.equal(page.data.mediaRestorePending, false);
    assert.equal(mediaCalls(env).length, before, '失权返回不追加取链');
    page.previewSiteMedia(previewEventOf(published.recordId));
    assert.equal(previewRows(env).length, 1, '失权后旧影像不可打开');
  }
  // 二、返回核对时普通网络失败：不恢复，保留错误提示。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const { page, published } = await openedRecordPage(env, ids, 'req-r3-network');
    const before = mediaCalls(env).length;
    page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
    const original = global.wx.cloud.callFunction;
    let failOnce = true;
    global.wx.cloud.callFunction = async args => {
      if (failOnce && args && args.data && args.data.action === 'getSiteRecordContext') {
        failOnce = false;
        throw Object.assign(new Error('request timeout'), { code: 'TIMEOUT' });
      }
      return original(args);
    };
    try {
      page.onShow();
      await wait(60);
    } finally { global.wx.cloud.callFunction = original; }
    assert.equal(page.data.siteRecords.length, 0, '核对失败不展示旧资料');
    assert.equal(page.data.siteRecordsEnabled, false);
    assert.equal(page.data.mediaRestorePending, false);
    assert.match(page.data.error, /timeout/);
    assert.equal(mediaCalls(env).length, before, '失败不自动重试');
  }
});

test('R3 返回时账号或响应异常：记录可见但旧影像不恢复', async () => {
  // 一、可信账号变化（同环境同项目，换了人）：不恢复。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const { page, published } = await openedRecordPage(env, ids, 'req-r3-actor');
    const before = mediaCalls(env).length;
    page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
    const restore = rewriteAction('getSiteRecordContext',
      result => ({ ...result, actorUserId: 'user-synthetic-other' }));
    try {
      page.onShow();
      await wait(60);
    } finally { restore(); }
    assert.equal(page.data.siteRecords.length, 1, '记录本身仍按列表展示');
    assert.equal(page.data.siteRecords[0].mediaRows.length, 0, '换账号不恢复旧URL');
    assert.equal(page.data.mediaRestorePending, false);
    assert.equal(page.data.recordMediaNotice, '', '不恢复时不展示影像说明');
    assert.equal(mediaCalls(env).length, before);
  }
  // 二、上下文缺可信账号（畸形响应）：按既有失败路径清空，不恢复。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const { page, published } = await openedRecordPage(env, ids, 'req-r3-malformed');
    page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
    const restore = rewriteAction('getSiteRecordContext', result => ({ ...result, actorUserId: '' }));
    try {
      page.onShow();
      await wait(60);
    } finally { restore(); }
    assert.equal(page.data.siteRecords.length, 0);
    assert.equal(page.data.siteRecordsEnabled, false);
    assert.equal(page.data.mediaRestorePending, false);
    assert.match(page.data.error, /结果未知/);
  }
  // 三、环境版本变化（入口仍允许，但已不是看图时的环境）：不恢复。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const { page, published } = await openedRecordPage(env, ids, 'req-r3-env');
    const before = mediaCalls(env).length;
    page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
    const originalAccount = global.wx.getAccountInfoSync;
    global.wx.getAccountInfoSync = () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'trial' } });
    try {
      page.onShow();
      await wait(60);
    } finally { global.wx.getAccountInfoSync = originalAccount; }
    assert.equal(page.data.siteRecords.length, 1, '入口仍允许，列表正常展示');
    assert.equal(page.data.siteRecords[0].mediaRows.length, 0, '环境变化不恢复旧URL');
    assert.equal(page.data.mediaRestorePending, false);
    assert.equal(mediaCalls(env).length, before);
  }
});

test('R3-a 请求发出后入口关闭：核对完成不恢复旧URL，也不保留旧影像操作能力', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const { page, published } = await openedRecordPage(env, ids, 'req-r3a-closed');
  const before = mediaCalls(env).length;
  const beforeTemp = env.storage.tempCalls.length;
  const urlsBefore = page.data.siteRecords[0].mediaRows.map(row => row.url);
  assert.equal(before, 3);
  page.previewSiteMedia(previewEventOf(published.recordId, urlsBefore[0]));
  const gate = gateActions(['getSiteRecordContext', 'listSiteRecords']);
  const originalAccount = global.wx.getAccountInfoSync;
  try {
    const openCtx = gate.arm();
    const openList = gate.arm();
    page.onShow();
    await wait(10);
    assert.equal(page.data.mediaRestorePending, true, '前置：上下文与列表已发出、响应暂扣');
    assert.equal(page.data.siteRecords.length, 0);
    // 请求已发出之后、响应到达之前，账号环境改为正式版：入口不再允许。
    global.wx.getAccountInfoSync = () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'release' } });
    openCtx(); openList();
    await wait(60);
  } finally { gate.restore(); global.wx.getAccountInfoSync = originalAccount; }

  assert.equal(page.data.siteRecordsEnabled, false, '入口关闭后不再保留现场记录展示');
  assert.equal(page.data.siteRecords.length, 0, '不展示核对前的记录');
  assert.equal(page.data.project, null);
  assert.equal(page.data.mediaRestorePending, false);
  assert.equal(page.data.recordMediaNotice, '');
  assert.match(page.data.error, /正式版/);
  // 旧URL既不在页面上，也不能由直接调用打开或重新取链。
  const previewBefore = previewRows(env).length;
  page.previewSiteMedia(previewEventOf(published.recordId, urlsBefore[0]));
  await page.loadMedia(mediaEvent(published.recordId));
  await wait(20);
  assert.equal(previewRows(env).length, previewBefore, '旧影像不可打开');
  assert.equal(mediaCalls(env).length, before, '恢复路径不自动取链');
  assert.equal(env.storage.tempCalls.length, beforeTemp, '服务端零新增临时链接');
  assert.equal(page.mediaReturn, null, '候选未残留');
  assert.equal(page.mediaRestore, null, '核对任务已收尾');
  assert.equal(env.drafts.size, 0, '不写入任何本机持久键');
});

test('R3-a 请求发出后环境作用域变化：入口仍允许也不恢复旧URL', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const { page, published } = await openedRecordPage(env, ids, 'req-r3a-scope');
  const before = mediaCalls(env).length;
  const urlsBefore = page.data.siteRecords[0].mediaRows.map(row => row.url);
  page.previewSiteMedia(previewEventOf(published.recordId, urlsBefore[0]));
  const gate = gateActions(['getSiteRecordContext', 'listSiteRecords']);
  const originalAccount = global.wx.getAccountInfoSync;
  try {
    const openCtx = gate.arm();
    const openList = gate.arm();
    page.onShow();
    await wait(10);
    assert.equal(page.data.mediaRestorePending, true);
    // 请求已发出之后切到体验版：入口仍允许，但已不是看图时的环境作用域。
    global.wx.getAccountInfoSync = () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'trial' } });
    openCtx(); openList();
    await wait(60);
  } finally { gate.restore(); global.wx.getAccountInfoSync = originalAccount; }

  assert.equal(page.data.siteRecordsEnabled, true, '入口仍允许，列表照常展示');
  assert.equal(page.data.siteRecords.length, 1);
  assert.equal(page.data.siteRecords[0].mediaRows.length, 0, '作用域变化不恢复旧URL');
  assert.equal(page.data.mediaRestorePending, false);
  assert.equal(page.data.recordMediaNotice, '', '不恢复时不展示影像说明');
  const previewBefore = previewRows(env).length;
  page.previewSiteMedia(previewEventOf(published.recordId, urlsBefore[0]));
  assert.equal(previewRows(env).length, previewBefore, '旧影像不可打开');
  assert.equal(mediaCalls(env).length, before, '零自动取链');
  // 记录的环境作用域取核对结束时的读取结果，不保留发送前的旧值。
  assert.equal(page.envScope && page.envScope.envVersion, 'trial');
  assert.equal(env.drafts.size, 0);
});

test('R3 返回时记录消失或媒体变化：不恢复旧URL，且不自动补分页请求', async () => {
  // 一、记录已不在本次返回列表。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const { page, published } = await openedRecordPage(env, ids, 'req-r3-gone');
    const listBefore = actionCalls(env, 'listSiteRecords').length;
    page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
    const restore = rewriteAction('listSiteRecords', result => ({ ...result,
      records: (result.records || []).filter(item => item.id !== published.recordId) }));
    try {
      page.onShow();
      await wait(60);
    } finally { restore(); }
    assert.equal(page.data.siteRecords.length, 0);
    assert.equal(page.data.mediaRestorePending, false);
    assert.equal(actionCalls(env, 'listSiteRecords').length - listBefore, 1, '只做一次列表复核，不追加分页');
    assert.ok(!env.calls.some(row => row.data && row.data.action === 'listSiteRecords' &&
      Number.isInteger(row.data.cursor) && row.data.cursor > 0), '不为命中分页外记录追加请求');
  }
  // 二、媒体少一张：编号/类型序列不一致，不恢复。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const { page, published } = await openedRecordPage(env, ids, 'req-r3-media');
    page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
    const restore = rewriteAction('listSiteRecords', result => ({ ...result,
      records: (result.records || []).map(item => item.id === published.recordId
        ? { ...item, media: item.media.slice(0, 2) } : item) }));
    try {
      page.onShow();
      await wait(60);
    } finally { restore(); }
    assert.equal(page.data.siteRecords.length, 1);
    assert.equal(page.data.siteRecords[0].media.length, 2);
    assert.equal(page.data.siteRecords[0].mediaRows.length, 0, '媒体序列变化不恢复');
    assert.equal(page.data.mediaRestorePending, false);
  }
  // 三、媒体顺序变化：同一批编号换了位置也不恢复。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const { page, published } = await openedRecordPage(env, ids, 'req-r3-order');
    page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
    const restore = rewriteAction('listSiteRecords', result => ({ ...result,
      records: (result.records || []).map(item => item.id === published.recordId
        ? { ...item, media: item.media.slice().reverse() } : item) }));
    try {
      page.onShow();
      await wait(60);
    } finally { restore(); }
    assert.equal(page.data.siteRecords[0].mediaRows.length, 0, '顺序变化不恢复');
  }
  // 四、编号相同但类型变化：同样不恢复。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const { page, published } = await openedRecordPage(env, ids, 'req-r3-type');
    page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
    const restore = rewriteAction('listSiteRecords', result => ({ ...result,
      records: (result.records || []).map(item => item.id === published.recordId
        ? { ...item, media: item.media.map((media, index) =>
          index === 0 ? { ...media, mediaType: 'video' } : media) } : item) }));
    try {
      page.onShow();
      await wait(60);
    } finally { restore(); }
    assert.equal(page.data.siteRecords[0].mediaRows.length, 0, '类型变化不恢复');
  }
});

test('R3 普通刷新仍清空，A→B→A 不复活旧候选', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const { page, published } = await openedRecordPage(env, ids, 'req-r3-refresh');
  const before = mediaCalls(env).length;
  page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
  // 看图后先做普通刷新（改日期）：候选丢弃，缩略图按原行为清空。
  page.changeDate({ detail: { value: '2026-11-05' } });
  await wait(60);
  assert.equal(page.data.siteRecords.length, 1);
  assert.equal(page.data.siteRecords[0].mediaRows.length, 0, '普通刷新仍清空缩略图');
  assert.equal(page.data.mediaRestorePending, false);
  // 之后再返回（A→B→A）：旧候选不得复活。
  page.onShow();
  await wait(60);
  assert.equal(page.data.siteRecords[0].mediaRows.length, 0, '旧候选不复活');
  assert.equal(mediaCalls(env).length, before, '全程零新增取链');
});

test('R3 看图回调与返回两种先后：失败即作废候选，迟到回调不改写已恢复状态', async () => {
  // 一、预览失败（未发生页面隐藏）：候选作废，随后返回不恢复。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const { page, published } = await openedRecordPage(env, ids, 'req-r3-fail-first');
    const before = mediaCalls(env).length;
    const stub = stubPreview();
    try {
      page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
      assert.equal(stub.calls.length, 1);
      assert.equal(typeof stub.calls[0].fail, 'function', '看图失败回调已登记');
      stub.calls[0].fail({ errMsg: 'previewImage:fail synthetic' });
      page.onShow();
      await wait(60);
    } finally { stub.restore(); }
    assert.equal(page.data.siteRecords.length, 1);
    assert.equal(page.data.siteRecords[0].mediaRows.length, 0, '看图失败不恢复旧影像');
    assert.equal(page.data.mediaRestorePending, false);
    assert.equal(mediaCalls(env).length, before, '失败路径不自动取链');
  }
  // 二、回调晚于返回：已恢复状态不被迟到回调改写。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const { page, published } = await openedRecordPage(env, ids, 'req-r3-late-callback');
    const before = mediaCalls(env).length;
    const stub = stubPreview();
    try {
      page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
      page.onShow();
      await wait(60);
      const urls = page.data.siteRecords[0].mediaRows.map(row => row.url);
      assert.equal(urls.length, 3);
      stub.calls[0].fail({ errMsg: 'late synthetic' });
      await wait(20);
      assert.deepEqual(page.data.siteRecords[0].mediaRows.map(row => row.url), urls,
        '迟到回调不改写已恢复的缩略图');
      assert.equal(mediaCalls(env).length, before);
    } finally { stub.restore(); }
  }
});

test('R3-b 核对进行中收到看图失败：按本次候选作废，不恢复旧URL', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const { page, published } = await openedRecordPage(env, ids, 'req-r3b-inflight');
  const before = mediaCalls(env).length;
  const urlsBefore = page.data.siteRecords[0].mediaRows.map(row => row.url);
  const stub = stubPreview();
  const gate = gateActions(['getSiteRecordContext', 'listSiteRecords']);
  try {
    page.previewSiteMedia(previewEventOf(published.recordId, urlsBefore[0]));
    assert.equal(stub.calls.length, 1);
    assert.equal(typeof stub.calls[0].fail, 'function');
    const openCtx = gate.arm();
    const openList = gate.arm();
    page.onShow();
    await wait(10);
    assert.equal(page.data.mediaRestorePending, true, '前置：候选已被取走、核对尚未完成');
    assert.equal(page.data.siteRecords.length, 0);
    // 失败落在核对进行中：候选已不在 mediaReturn，只能按归属作废正在核对的任务。
    stub.calls[0].fail({ errMsg: 'previewImage:fail synthetic' });
    openCtx(); openList();
    await wait(60);
  } finally { gate.restore(); stub.restore(); }

  assert.equal(page.data.siteRecords.length, 1, '列表本身仍按核对结果展示');
  assert.equal(page.data.siteRecordsEnabled, true);
  assert.equal(page.data.siteRecords[0].mediaRows.length, 0, '看图失败后不恢复旧URL');
  assert.equal(page.data.mediaRestorePending, false);
  assert.equal(page.data.recordMediaNotice, '', '不恢复时不展示影像说明');
  const previewBefore = previewRows(env).length;
  page.previewSiteMedia(previewEventOf(published.recordId, urlsBefore[0]));
  assert.equal(previewRows(env).length, previewBefore, '旧URL不可再打开');
  assert.equal(mediaCalls(env).length, before, '失败路径零自动取链');
  assert.equal(page.mediaRestore, null);
  assert.equal(env.drafts.size, 0);
});

test('R3-b 旧失败回调不影响新任务：迟到的旧失败不改写，新一轮核对仍按自身候选恢复', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const { page, published } = await openedRecordPage(env, ids, 'req-r3b-newtask');
  const before = mediaCalls(env).length;
  const urlsBefore = page.data.siteRecords[0].mediaRows.map(row => row.url);
  const stub = stubPreview();
  const gate = gateActions(['getSiteRecordContext', 'listSiteRecords']);
  try {
    // 第一轮：看图→返回→恢复完成。
    page.previewSiteMedia(previewEventOf(published.recordId, urlsBefore[0]));
    page.onShow();
    await wait(60);
    assert.deepEqual(page.data.siteRecords[0].mediaRows.map(row => row.url), urlsBefore, '第一轮已恢复');
    // 第二轮：再次看图产生新候选，并进入核对。
    page.previewSiteMedia(previewEventOf(published.recordId, urlsBefore[0]));
    assert.equal(stub.calls.length, 2);
    const openCtx = gate.arm();
    const openList = gate.arm();
    page.onShow();
    await wait(10);
    assert.equal(page.data.mediaRestorePending, true);
    // 第一轮的迟到失败此刻到达：只按第一轮候选归属，不得作废第二轮。
    stub.calls[0].fail({ errMsg: 'late synthetic' });
    openCtx(); openList();
    await wait(60);
  } finally { gate.restore(); stub.restore(); }

  assert.equal(page.data.siteRecords[0].mediaRows.length, 3, '新一轮核对仍恢复三张');
  assert.deepEqual(page.data.siteRecords[0].mediaRows.map(row => row.url), urlsBefore, '恢复的仍是原链接');
  assert.equal(page.data.mediaRestorePending, false);
  assert.equal(page.data.recordMediaNotice.length > 0, true);
  assert.equal(mediaCalls(env).length, before, '两轮恢复零新增取链');
  assert.equal(env.drafts.size, 0);
});

test('R3 恢复只作用于对应记录；显式再次点击仍逐张重新授权', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const first = await publishWithImages(env, ids, 'req-r3-pair-a');
  const second = await publishWithImages(env, ids, 'req-r3-pair-b');
  const page = await siteProjectPage(env, ids);
  await page.loadMedia(mediaEvent(first.recordId));
  await wait(20);
  const firstUrls = page.data.siteRecords.find(item => item.id === first.recordId).mediaRows.map(row => row.url);
  const before = mediaCalls(env).length;
  assert.equal(before, 3);
  page.previewSiteMedia(previewEventOf(first.recordId, firstUrls[0]));
  page.onShow();
  await wait(60);
  const a = page.data.siteRecords.find(item => item.id === first.recordId);
  const b = page.data.siteRecords.find(item => item.id === second.recordId);
  assert.deepEqual(a.mediaRows.map(row => row.url), firstUrls, '记录A恢复原链接');
  assert.equal(b.mediaRows.length, 0, '记录B不获得记录A的影像');
  assert.equal(mediaCalls(env).length, before, '恢复零新增取链');
  // 显式再次点击查看：仍按原行为逐张重新授权。
  await page.loadMedia(mediaEvent(first.recordId));
  await wait(20);
  assert.equal(mediaCalls(env).length - before, 3, '显式再次点击重新授权三次');
  assert.equal(page.data.siteRecords.find(item => item.id === first.recordId).mediaRows.length, 3);
});

test('R3 核对期间离页或再刷新：迟到回包不恢复旧URL、零 setData', async () => {
  // 一、核对期间离页。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const { page, published } = await openedRecordPage(env, ids, 'req-r3-unload');
    const before = mediaCalls(env).length;
    page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
    const gate = gateActions(['getSiteRecordContext', 'listSiteRecords']);
    try {
      const openCtx = gate.arm();
      const openList = gate.arm();
      page.onShow();
      await wait(10);
      let setDataCalls = 0;
      const rawSetData = page.setData.bind(page);
      page.setData = values => { setDataCalls += 1; rawSetData(values); };
      page.onUnload();
      openCtx(); openList();
      await wait(60);
      assert.equal(setDataCalls, 0, '离页后零 setData');
      assert.equal(page.data.siteRecords.length, 0);
      assert.equal(mediaCalls(env).length, before);
    } finally { gate.restore(); }
  }
  // 二、核对期间再次刷新（世代变化）：旧回包不恢复、不污染新页面。
  {
    const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
    const { page, published } = await openedRecordPage(env, ids, 'req-r3-stale');
    const before = mediaCalls(env).length;
    page.previewSiteMedia(previewEventOf(published.recordId, page.data.siteRecords[0].mediaRows[0].url));
    const gate = gateActions(['getSiteRecordContext', 'listSiteRecords']);
    try {
      const openCtx = gate.arm();
      const openList = gate.arm();
      page.onShow();
      await wait(10);
      page.refresh();                 // 普通刷新接管：旧核对作废
      await wait(40);
      openCtx(); openList();
      await wait(60);
      assert.equal(page.data.siteRecords.length, 1);
      assert.equal(page.data.siteRecords[0].mediaRows.length, 0, '旧回包不恢复');
      assert.equal(page.data.mediaRestorePending, false);
      assert.equal(mediaCalls(env).length, before, '失效核对不追加取链');
    } finally { gate.restore(); }
  }
});

// ==================== 第24组：视频最大时长判定（业务包有限差分） ====================
// 依据 docs/CodeBuddy任务-视频最大时长判定最小修正-20261114.md §2–§4：
// 用真实 probe（只替 spawn/fs/计时器/字节来源）与真实固化处理器验证；
// 合成的是「进程输出」这一外部边界，不是判定算法；未执行真实媒体、未读真实素材。
function videoRaw(config, container, streams) {
  return JSON.stringify({ format: { format_name: config.allowedFormatNames[0], duration: container },
    streams: streams.map(duration => ({ codec_type: 'video', duration })) });
}
async function probeVideoRaw(config, raw) {
  const rt = jpegProbe({ raw });
  return realProbeModule.detectProbe(rt.args(config, 'video'));
}
// 真实 probe → 真实固化：只把检测边界接到真实 probe，其余走产品链路。
async function confirmVideoReal(env, ids, requestId, raw, declaredOverrides = {}) {
  armJpegDetect(env, { raw });
  env.setOpenid('openid-worker');
  const declared = declaredFor('video', declaredOverrides);
  const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
    projectId: ids.projectId, requestId, declared,
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  const stored = await env.storage.upload({ cloudPath: prepared.cloudPath,
    filePath: `synthetic-${requestId}`, openid: 'openid-worker', declared });
  const result = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
    projectId: ids.projectId, requestId, uploadId: prepared.uploadId, fileID: stored.fileID,
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  return { declared, result };
}
// 把已算出的真实检测结果交固化出口：用于清理/关闭未知等收尾事实。
async function confirmVideoWithDetection(env, ids, tag, out, declaredOverrides = {}) {
  const requestId = `req-video-max-${tag}`;
  const assets = await directUpload(env, ids, 'openid-worker', requestId,
    { type: 'video', count: 1, skipConfirm: true, declaredOverride: declaredOverrides });
  env.boundaries.detect = async () => out;
  const result = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
    projectId: ids.projectId, requestId, uploadId: assets[0].uploadId,
    fileID: assets[0].fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, trade: '水电' });
  return result;
}

test('视频最大时长：容器与各视频流合法且≤60时返回最大值，差值本身不再拒绝', async () => {
  const env = setup();
  const config = jpegProbeConfig(env);
  // 每行：容器秒、视频流秒数组、期望测量值（全部合法且 ≤60）。
  for (const [container, streams, expected] of [
    ['9.8', ['9.8'], 9.8],                    // 等值对照
    ['9.8', ['9.766667'], 9.8],               // 容器略长
    ['9.766667', ['9.8'], 9.8],               // 视频流略长：不能只返回容器值
    ['60', ['59.97'], 60],                    // 60 边界（容器）
    ['59.97', ['60'], 60],                    // 60 边界（视频流）
    ['60', ['60'], 60],
    ['60', ['12.5'], 60],                     // 较大差值但都合法：不再仅因差值拒绝
    ['12.5', ['60'], 60],
    ['9.5', ['9.8', '9.6'], 9.8],             // 多视频流：最大值在首项
    ['9.5', ['9.6', '9.8'], 9.8],             // 多视频流：最大值在非首项
    ['59', ['58', '59.5', '59.25'], 59.5]     // 多视频流：最大值在中间项
  ]) {
    const out = await probeVideoRaw(config, videoRaw(config, container, streams));
    const label = `${container}/${streams.join(',')}`;
    assert.equal(out.verdict, 'pass', label + ' 应通过');
    assert.equal(out.reason, 'OK', label);
    assert.equal(out.measured.durationSeconds, expected, label + ' 取全部时长最大值');
    assert.equal(out.measured.videoStreams, streams.length, label + ' 视频流数量');
    assert.equal(out.measured.format, config.allowedFormatNames[0]);
    assert.equal(out.cleanup, 'CONFIRMED', label + ' 清理已确认');
    assert.equal(out.argsSha256, sha256(Buffer.from(config.probeArgs.join(' '))), label + ' 视频参数摘要');
  }
});

test('视频时长：任一项超限或缺失/非法时长继续拒绝，不取整到 60', async () => {
  const env = setup();
  const config = jpegProbeConfig(env);
  // 一、超限：容器或任一视频流，含 60.0001 与 61，均不得被舍入放行。
  for (const [label, container, streams] of [
    ['容器 60.0001', '60.0001', ['60']],
    ['视频流 60.0001', '60', ['60.0001']],
    ['容器 60.000001', '60.000001', ['59.5']],
    ['容器 61', '61', ['61']],
    ['容器 59 / 视频流 61', '59', ['61']],
    ['第二个视频流 61', '60', ['60', '61']],
    ['三个视频流末项超限', '59', ['58', '59', '60.5']]
  ]) {
    const out = await probeVideoRaw(config, videoRaw(config, container, streams));
    assert.equal(out.verdict, 'fail', label);
    assert.equal(out.reason, 'DURATION_EXCEEDS_60S', label + ' 超限即拒绝');
    assert.equal(out.measured, undefined, label + ' 不返回测量值');
    assert.equal(out.cleanup, 'CONFIRMED', label + ' 仍完成清理');
  }
  // 二、缺失/非法/非有限/非正数：容器与任一视频流都继续拒绝（不把缺失当 0）。
  for (const [label, container, streams] of [
    ['容器缺失', undefined, ['9.8']],
    ['容器 N/A', 'N/A', ['9.8']],
    ['容器空串', '', ['9.8']],
    ['容器 0', 0, ['9.8']],
    ['容器负数', -1, ['9.8']],
    ['容器非字符串布尔', true, ['9.8']],
    ['视频流缺失', '9.8', [undefined]],
    ['视频流 null', '9.8', [null]],
    ['视频流 NaN 字符串', '9.8', ['NaN']],
    ['视频流 Infinity 字符串', '9.8', ['Infinity']],
    ['视频流 0', '9.8', [0]],
    ['视频流负数', '9.8', [-0.5]],
    ['第二个视频流缺失', '9.8', ['9.8', undefined]]
  ]) {
    const out = await probeVideoRaw(config, videoRaw(config, container, streams));
    assert.equal(out.verdict, 'fail', label);
    assert.equal(out.reason, 'DURATION_INVALID', label + ' 非法时长拒绝');
  }
  // 三、既有前置保护不减：非法 JSON / 格式白名单 / 无视频流。
  const badJson = await probeVideoRaw(config, 'not-json');
  assert.equal(badJson.reason, 'PROBE_OUTPUT_INVALID_JSON');
  const badFormat = await probeVideoRaw(config, JSON.stringify({
    format: { format_name: 'exe', duration: '9.8' },
    streams: [{ codec_type: 'video', duration: '9.8' }] }));
  assert.equal(badFormat.reason, 'FORMAT_NOT_ALLOWED');
  const noVideo = await probeVideoRaw(config, JSON.stringify({
    format: { format_name: config.allowedFormatNames[0], duration: '9.8' },
    streams: [{ codec_type: 'audio', duration: '9.8' }] }));
  assert.equal(noVideo.reason, 'NO_VIDEO_STREAM');
});

test('视频最大时长穿真实 probe→真实固化：最大值被消费，声明差>1秒仍拒绝，超限零正式写', async () => {
  // ① 最大值来自第二个视频流（容器较短）：检测最大值被固化消费并写入候选。
  {
    const env = setup(); const ids = await seed(env);
    const raw = videoRaw(env.mediaConfig, '9.5', ['9.4', '9.8']);
    const one = await confirmVideoReal(env, ids, 'req-video-max-stream', raw, { durationSeconds: 9.8 });
    assert.equal(one.result.ok, true, JSON.stringify(one.result));
    assert.equal(one.result.status, 'confirmed');
    const asset = mediaAsset(env);
    assert.equal(asset.frozen.detection.verdict, 'pass');
    assert.deepEqual(asset.frozen.detection.measured,
      { format: env.mediaConfig.allowedFormatNames[0], videoStreams: 2, durationSeconds: 9.8 },
      '固化快照保存的是容器与各流的最大值，不是容器值');
    assert.equal(env.boundaries.writeFinalCalls.length, 1);
    assert.equal(finalObjects(env).length, 1);
    assert.equal(asset.frozen.detection.argsSha256,
      sha256(Buffer.from(env.mediaConfig.probeArgs.join(' '))));
    assert.equal(asset.frozen.detection.toolSha256, sha256(PROBE_BINARY));
  }
  // ② 最大测量值与声明差 >1 秒：既有 MEDIA_FACT_MISMATCH 仍拒绝，零正式写。
  {
    const env = setup(); const ids = await seed(env);
    const raw = videoRaw(env.mediaConfig, '9.5', ['9.8']);
    const one = await confirmVideoReal(env, ids, 'req-video-max-declared', raw, { durationSeconds: 15 });
    assert.equal(one.result.code, 'MEDIA_FACT_MISMATCH', '声明差超 1 秒仍拒绝');
    assertNoFormalWrite(env, '声明差超 1 秒');
  }
  // ③ 合法对照：差值恰为 1 秒仍通过（1 秒语义未改，未搬作容器/流容差）。
  {
    const env = setup(); const ids = await seed(env);
    const raw = videoRaw(env.mediaConfig, '12.5', ['11.5']);
    const one = await confirmVideoReal(env, ids, 'req-video-max-one', raw, { durationSeconds: 11.5 });
    assert.equal(one.result.ok, true, JSON.stringify(one.result));
    assert.equal(one.result.status, 'confirmed');
    assert.equal(mediaAsset(env).frozen.detection.measured.durationSeconds, 12.5);
  }
  // ④ 视频流 60.0001 秒：检测超限经固化出口拒绝，零正式写、不舍入到 60。
  {
    const env = setup(); const ids = await seed(env);
    const raw = videoRaw(env.mediaConfig, '60', ['60.0001']);
    const one = await confirmVideoReal(env, ids, 'req-video-max-over', raw, { durationSeconds: 60 });
    assert.equal(one.result.code, 'DURATION_EXCEEDS_60S');
    assert.equal(one.result.facts.primaryFailure, 'DURATION_EXCEEDS_60S');
    assertNoFormalWrite(env, '视频流 60.0001 秒');
  }
});

test('视频时长收尾：内容超限叠加清理失败、合法内容清理失败、关闭未知均零正式写', async () => {
  const env = setup();
  const config = jpegProbeConfig(env);
  // ① 内容超限 + 清理失败：内容首因保留，清理事实独立。
  {
    const run = setup(); const ids = await seed(run);
    const rt = jpegProbe({ raw: videoRaw(config, '61', ['61']), cleanupFails: true });
    const out = await realProbeModule.detectProbe(rt.args(config, 'video'));
    assert.equal(out.verdict, 'fail');
    assert.equal(out.reason, 'DURATION_EXCEEDS_60S', '内容首因不得被清理失败吞掉');
    assert.equal(out.cleanup, 'PARTIAL_UNCONFIRMED');
    assert.equal(out.cleanupFailure, true);
    assert.equal(out.detectionVerdict, 'fail');
    const pipeline = await confirmVideoWithDetection(run, ids, 'over-cleanup', out, { durationSeconds: 60 });
    assert.equal(pipeline.code, 'DURATION_EXCEEDS_60S');
    assert.equal(pipeline.facts.cleanup, 'PARTIAL_UNCONFIRMED');
    assertNoFormalWrite(run, '超限叠加清理失败');
  }
  // ② 合法内容（60/59.97）+ 清理失败：检测如实通过，清理失败成为主因。
  {
    const run = setup(); const ids = await seed(run);
    const rt = jpegProbe({ raw: videoRaw(config, '60', ['59.97']), cleanupFails: true });
    const out = await realProbeModule.detectProbe(rt.args(config, 'video'));
    assert.equal(out.verdict, 'fail');
    assert.equal(out.reason, 'PROBE_CLEANUP_FAILED');
    assert.equal(out.detectionVerdict, 'pass', '合法最大时长确实通过校验');
    assert.equal(out.cleanup, 'PARTIAL_UNCONFIRMED');
    const pipeline = await confirmVideoWithDetection(run, ids, 'legal-cleanup', out, { durationSeconds: 60 });
    assert.equal(pipeline.code, 'MEDIA_DETECTION_CLEANUP_FAILED');
    assert.equal(pipeline.facts.cleanup, 'PARTIAL_UNCONFIRMED');
    assertNoFormalWrite(run, '合法内容清理失败');
  }
  // ③ 关闭未知：不提前清理临时输入，保持未决、零正式写。
  {
    const run = setup(); const ids = await seed(run);
    const rt = jpegProbe({ raw: videoRaw(config, '60', ['59.97']), noClose: true });
    const pending = realProbeModule.detectProbe(rt.args(config, 'video'));
    for (let i = 0; i < 20 && rt.timers.rows.length === 0; i++) await wait(1);
    rt.timers.fire(0);
    for (let i = 0; i < 20 && rt.timers.rows.length < 2; i++) await wait(1);
    rt.timers.fire(1);
    const out = await pending;
    assert.equal(out.verdict, 'unknown');
    assert.equal(out.cleanup, 'NOT_ATTEMPTED_CLOSE_UNKNOWN');
    assert.equal(out.closeUnknown, true);
    assert.equal(rt.ledger.unlink, 0, '关闭未知不清理临时输入');
    assert.equal(rt.ledger.rmdir, 0);
    const pipeline = await confirmVideoWithDetection(run, ids, 'close-unknown', out, { durationSeconds: 60 });
    assert.equal(pipeline.code, 'MEDIA_DETECTION_CLOSE_UNKNOWN');
    assert.equal(pipeline.facts.cleanup, 'NOT_ATTEMPTED_CLOSE_UNKNOWN');
    assertNoFormalWrite(run, '关闭未知');
  }
});

// ==================== 第25组：未发布失败草稿本机结束与保留 ====================
// 依据 docs/CodeBuddy任务-未发布失败草稿本机结束与保留-20261114.md §2–§4：
// 穿真实 record 页与真实 site-record-draft，只替本机存储/确认交互/网络等外部边界。
// 全部为合成账号与草稿，不读原手机草稿、不做任何云调用或媒体执行。
const ARCHIVE_KEY = 'site.record.draft.finished.v1';

function archiveRaw(env) { return env.drafts.get(ARCHIVE_KEY) || ''; }
function archiveEntries(env) {
  const raw = archiveRaw(env);
  return raw ? (JSON.parse(raw).entries || {}) : {};
}
function actionCount(env, action) {
  return env.calls.filter(row => row.data.action === action).length;
}
async function openRecordPage(env, ids) {
  installSiteProof([ids.projectId]);
  env.setOpenid('openid-worker');
  const page = loadPage('record/record.js');
  page.onLoad({ projectId: ids.projectId, mode: 'site' });
  await wait();
  return page;
}
// 发布前被明确拒绝的真实失败草稿：state=failed、publishSent=false、无负载、零上传行。
async function failedBeforePublish(env, ids, count = 3) {
  const page = await openRecordPage(env, ids);
  assert.equal(page.data.project.id, ids.projectId);
  page.setData({ location: '厨房、客卫', note: '虚构测试：本机失败草稿' });
  for (let i = 0; i < count; i++) {
    await page.capture({ currentTarget: { dataset: { type: 'image' } } });
    await wait(3);
  }
  assert.equal(page.data.media.length, count);
  env.db.data.projects[ids.projectId].scheduleWriteMode = 'maintenance';
  await page.submit();
  await wait(60);
  env.db.data.projects[ids.projectId].scheduleWriteMode = 'ready';
  const saved = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(saved.state, 'failed');
  assert.equal(saved.publishSent, false);
  assert.equal(Object.prototype.hasOwnProperty.call(saved, 'publishPayload'), false);
  assert.equal(saved.uploads.length, 0);
  assert.equal(page.data.canFinishDraft, true, '失败草稿必须出现本机结束入口');
  return { page, saved };
}
// 测试用上传行：只用于构造「已上传/已确认/尚未发送」三种允许结束的既有进度。
function uploadRowFor(item, index, status) {
  return {
    mediaId: item.id, uploadId: `mu_synthetic_${index}_${item.id}`,
    cloudPath: `temp/site-records/synthetic/${item.id}.jpg`,
    fileID: status === 'prepared' ? ''
      : `cloud://${TARGET_ENV}.${SYNTHETIC_BUCKET}/temp/site-records/synthetic/${item.id}.jpg`,
    declared: item.declared, status
  };
}
// 直接改写磁盘草稿形状：值为 undefined 的键按「属性不存在」处理。
function mutateDraft(env, patch) {
  const record = JSON.parse(env.drafts.get(DRAFT_KEY));
  const next = { ...record, ...patch };
  for (const key of Object.keys(patch)) if (patch[key] === undefined) delete next[key];
  env.drafts.set(DRAFT_KEY, JSON.stringify(next));
  return env.drafts.get(DRAFT_KEY);
}

test('A 本机结束失败草稿：确认前零持久写，确认后保留完整快照并解除占用，零云调用', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  // 补两行既有进度（已确认/已上传）：仍属允许结束的上传阶段。
  const rows = [uploadRowFor(page.data.media[0], 0, 'confirmed'),
    uploadRowFor(page.data.media[1], 1, 'uploaded')];
  assert.equal(draftMod.finish(saved.requestId, { uploads: rows, state: 'failed' }), true);
  const diskBefore = env.drafts.get(DRAFT_KEY);
  const calls = env.calls.length;
  const uploadCalls = env.storage.uploadCalls.length;

  page.finishFailedDraft();
  assert.equal(env.modals.length, 1, '只弹一次确认');
  const modal = env.modals[0];
  assert.match(modal.content, /只结束本机/);
  assert.match(modal.content, /云端旧意图与已上传文件不会删除/);
  assert.equal(env.drafts.get(DRAFT_KEY), diskBefore, '确认前不得有任何持久写');
  assert.equal(archiveRaw(env), '', '确认前不得写快照');

  modal.success({ confirm: false });
  assert.equal(env.drafts.get(DRAFT_KEY), diskBefore, '取消：零持久写');
  assert.equal(archiveRaw(env), '');
  assert.equal(page.data.draftFinished, false);

  page.finishFailedDraft();
  assert.equal(env.modals.length, 2);
  env.modals[1].success({ confirm: true });

  const entry = archiveEntries(env)[saved.requestId];
  assert.ok(entry, '必须按原编号写入快照');
  assert.deepEqual(entry.draft, JSON.parse(diskBefore), '快照必须是完整旧记录');
  assert.equal(entry.envId, TARGET_ENV);
  assert.equal(entry.userId, ids.workerUserId);
  assert.equal(entry.projectId, ids.projectId);
  assert.equal(entry.reason, 'LOCAL_FAILED_BEFORE_PUBLISH');
  assert.equal(entry.timeSource, 'device-clock', '结束时间来源必须标注');
  assert.match(entry.archivedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(draftMod.read().state, 'none', '当前占用已解除');
  assert.equal(env.drafts.has(DRAFT_KEY), false);

  assert.equal(page.data.draftFinished, true);
  assert.match(page.data.draftNotice, /已结束并保留；云端旧意图未删除/);
  assert.equal(page.data.canFinishDraft, false);
  assert.equal(page.data.media.length, 0);
  assert.equal(page.data.uploads.length, 0);
  assert.equal(page.data.unknownResult, false);
  assert.equal(page.data.draftLocked, false);

  assert.equal(env.calls.length, calls, '结束动作零云调用');
  assert.equal(env.storage.uploadCalls.length, uploadCalls, '零上传');
  assert.equal(actionCount(env, 'publishSiteRecord'), 0, '零发布');
  assert.equal(env.ui.filter(row => row.type === 'toast').length, 0, '不得提示发布成功');
  assert.equal(env.ui.filter(row => row.type === 'navigateBack').length, 0, '不自动导航');

  await page.capture({ currentTarget: { dataset: { type: 'image' } } });
  assert.equal(page.data.media.length, 0, '结束后旧页不再拍摄');
  await page.submit();
  await wait(20);
  assert.equal(env.calls.length, calls, '结束后不得再有任何云调用');
  assert.match(page.data.submitError, /已结束/);
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
});

test('A 结束后重建不复活旧草稿；用户主动新建一笔走新编号，旧快照不被覆盖', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  page.finishFailedDraft();
  env.modals[0].success({ confirm: true });
  assert.equal(page.data.draftFinished, true);
  const archivedRaw = archiveRaw(env);
  assert.ok(archivedRaw);
  page.onUnload();

  const next = await readyRecordPage(env, ids);
  assert.notEqual(next.requestId, saved.requestId, '新页面必须使用新编号');
  assert.equal(next.data.media.length, 0, '不得把快照恢复成当前草稿');
  assert.equal(next.data.canFinishDraft, false);
  assert.equal(next.data.draftLocked, false);
  assert.equal(next.data.draftFinished, false);
  assert.equal(require('../miniprogram/utils/site-record-draft').read().state, 'none');

  await fillAndCapture(next, 'image', 3);
  await next.submit();
  await wait(120);
  assert.equal(next.completed, true, '新的有效安排下用户主动新建可正常发布');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  const fresh = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(fresh.state, 'published');
  assert.notEqual(fresh.requestId, saved.requestId);
  assert.equal(archiveRaw(env), archivedRaw, '新笔不得覆盖旧快照');
});

test('A 无有效安排时可结束但不能新提交：页面保留项目与入口，提交零发送', async () => {
  const env = setup(); const ids = await seed(env);
  await failedBeforePublish(env, ids);
  env.db.data.schedules[ids.scheduleId].status = 'cancelled';
  const page = await openRecordPage(env, ids);
  assert.equal(page.data.project.id, ids.projectId, '恢复失败草稿不得清空项目');
  assert.equal(page.data.writableBlocked, true);
  assert.match(page.data.error, /今天没有|不可写/);
  assert.equal(page.data.canFinishDraft, true, '纯本机处理入口仍可显示');
  assert.equal(page.data.options.length, 0);
  const calls = env.calls.length;
  await page.submit();
  await wait(20);
  assert.equal(env.calls.length, calls, '没有有效安排不得为「结束」或「提交」发云请求');
  assert.match(page.data.submitError, /不能新建或重新提交/);
  page.finishFailedDraft();
  assert.equal(env.modals.length, 1);
  env.modals[0].success({ confirm: true });
  assert.equal(page.data.draftFinished, true);
  assert.equal(Object.keys(archiveEntries(env)).length, 1);
  assert.equal(env.calls.length, calls, '结束动作零云调用');
});

test('B 严格准入：每种禁止状态都拒绝结束，磁盘原字节不变、零发送、零快照', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const scope = { envId: TARGET_ENV, userId: ids.workerUserId, projectId: ids.projectId };
  const baseRaw = env.drafts.get(DRAFT_KEY);
  const media = page.data.media;
  const payload = { requestId: saved.requestId, scheduleId: saved.scheduleId,
    scheduleVersion: saved.scheduleVersion, location: saved.location, note: saved.note,
    media: [{ uploadId: 'mu_synthetic_payload', fileID: `cloud://${TARGET_ENV}.${SYNTHETIC_BUCKET}/final/x.jpg`,
      declared: media[0].declared }] };
  const cases = [
    ['state=draft', { state: 'draft' }],
    ['state=uploading 未发送', { state: 'uploading' }],
    ['state=published', { state: 'published' }],
    ['publishSent 缺失', { publishSent: undefined }],
    ['publishSent=true 已发送', { state: 'uploading', publishSent: true, publishPayload: payload }],
    ['state=unknown 结果未知', { state: 'unknown', publishSent: true, publishPayload: payload }],
    ['存在 publishPayload', { publishPayload: payload }],
    ['uploads 含 sending', { uploads: [{ ...uploadRowFor(media[0], 0, 'prepared'), status: 'sending' }] }],
    ['uploads 含 upload_unknown', { uploads: [{ ...uploadRowFor(media[0], 0, 'prepared'), status: 'upload_unknown' }] }],
    ['跨账号', { userId: 'u_other_synthetic_worker' }],
    ['跨项目', { projectId: 'p_other_synthetic_project' }],
    ['跨环境', { envId: 'cloud1-other-synthetic-env' }],
    ['原编号不一致', { requestId: 'req-synthetic-other-number' }]
  ];
  for (const [label, patch] of cases) {
    env.drafts.set(DRAFT_KEY, baseRaw);
    const raw = mutateDraft(env, patch);
    const calls = env.calls.length;
    const out = draftMod.finishLocal(scope, saved.requestId);
    assert.equal(out.ok, false, label + ' 必须拒绝');
    assert.equal(env.drafts.get(DRAFT_KEY), raw, label + '：原磁盘字节不变');
    assert.equal(archiveRaw(env), '', label + '：不得写入快照');
    assert.equal(env.calls.length, calls, label + '：零发送');
    assert.equal(page.data.draftFinished, false, label);
  }
  // 页面按钮之外的方法入口同样拒绝（不能靠隐藏/disabled 代替校验）。
  for (const patch of [{ state: 'uploading' }, { publishSent: undefined },
    { uploads: [{ ...uploadRowFor(media[0], 0, 'prepared'), status: 'sending' }] }]) {
    env.drafts.set(DRAFT_KEY, baseRaw);
    const raw = mutateDraft(env, patch);
    const modals = env.modals.length;
    page.finishFailedDraft();
    assert.equal(env.modals.length, modals, '直接调用方法也不得弹出确认');
    assert.equal(env.drafts.get(DRAFT_KEY), raw);
    assert.equal(archiveRaw(env), '');
  }
  // 畸形草稿：保留原字节，不当作可结束。
  env.drafts.set(DRAFT_KEY, '{broken-json');
  assert.equal(draftMod.finishLocal(scope, saved.requestId).ok, false);
  assert.equal(env.drafts.get(DRAFT_KEY), '{broken-json');
  assert.equal(archiveRaw(env), '');
  // 入口关闭（正式版）：零确认、零持久写。
  env.drafts.set(DRAFT_KEY, baseRaw);
  const accountInfo = global.wx.getAccountInfoSync;
  global.wx.getAccountInfoSync = () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'release' } });
  const modals = env.modals.length;
  page.finishFailedDraft();
  assert.equal(env.modals.length, modals, '入口关闭不得弹确认');
  assert.equal(env.drafts.get(DRAFT_KEY), baseRaw);
  assert.equal(archiveRaw(env), '');
  global.wx.getAccountInfoSync = accountInfo;
  // 失权：页面零展示，直接调用方法也不结束。
  env.db.data.project_members[memberRow(env, ids.workerUserId)].status = 'left';
  const blocked = await openRecordPage(env, ids);
  assert.equal(blocked.data.project, null, '失权不得展示旧资料');
  assert.equal(blocked.data.canFinishDraft, false);
  blocked.finishFailedDraft();
  assert.equal(env.modals.length, modals);
  assert.equal(env.drafts.get(DRAFT_KEY), baseRaw);
  assert.equal(archiveRaw(env), '');
});

test('C 快照写入失败：不丢原草稿、不显示完成、不开放新笔；重建后仍只能重试', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  const baseRaw = env.drafts.get(DRAFT_KEY);
  const set = global.wx.setStorageSync;
  global.wx.setStorageSync = (key, value) => {
    if (key === ARCHIVE_KEY) throw new Error('synthetic disk full');
    return set(key, value);
  };
  const calls = env.calls.length;
  page.finishFailedDraft();
  env.modals[0].success({ confirm: true });
  assert.equal(page.data.draftFinished, false);
  assert.match(page.data.submitError, /快照未能保存/);
  assert.equal(env.drafts.get(DRAFT_KEY), baseRaw, '原草稿不得丢失');
  assert.equal(archiveRaw(env), '');
  assert.equal(env.calls.length, calls);
  global.wx.setStorageSync = set;

  // 页面重建：内存标志不能伪装成已结束。
  page.onUnload();
  const again = await openRecordPage(env, ids);
  assert.equal(again.data.draftFinished, false);
  assert.equal(again.data.canFinishDraft, true);
  assert.equal(again.requestId, saved.requestId, '仍占用原编号');
  again.finishFailedDraft();
  env.modals[1].success({ confirm: true });
  assert.equal(again.data.draftFinished, true);
  assert.ok(archiveEntries(env)[saved.requestId]);
});

test('C 快照写入失败与解除占用失败：不解锁、保留可识别快照、幂等重试不覆盖', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  const baseRaw = env.drafts.get(DRAFT_KEY);
  const set = global.wx.setStorageSync;

  // 一、快照写入抛错：直接停止，草稿原字节不变。
  // （「写入落成空表」属完整归档核验失败，由 R2-d 用例单独覆盖。）
  global.wx.setStorageSync = (key, value) => {
    if (key === ARCHIVE_KEY) throw new Error('synthetic archive write failure');
    return set(key, value);
  };
  page.finishFailedDraft();
  env.modals[0].success({ confirm: true });
  assert.equal(page.data.draftFinished, false);
  assert.match(page.data.submitError, /快照未能保存/);
  assert.equal(env.drafts.get(DRAFT_KEY), baseRaw);
  global.wx.setStorageSync = set;

  // 二、解除占用抛错：快照已写入，原草稿仍在，不报告完成。
  const remove = global.wx.removeStorageSync;
  global.wx.removeStorageSync = () => { throw new Error('synthetic remove failed'); };
  page.finishFailedDraft();
  env.modals[1].success({ confirm: true });
  assert.equal(page.data.draftFinished, false);
  assert.match(page.data.submitError, /未能解除占用/);
  assert.equal(env.drafts.get(DRAFT_KEY), baseRaw);
  const first = archiveEntries(env)[saved.requestId];
  assert.ok(first, '快照必须保留为可识别记录');
  assert.deepEqual(first.draft, JSON.parse(baseRaw));

  // 三、解除占用静默无效：不得报告已完成，且必须留下「解除未确认」持久标记。
  global.wx.removeStorageSync = () => {};
  page.finishFailedDraft();
  env.modals[2].success({ confirm: true });
  assert.equal(page.data.draftFinished, false);
  assert.match(page.data.submitError, /未确认清空|仍未清除/);
  assert.equal(env.drafts.get(DRAFT_KEY), baseRaw);
  assert.ok(JSON.parse(env.drafts.get('site.record.draft.runtime.v1')).release,
    '解除未确认必须留下持久标记');

  // 四、恢复后重试：同编号同快照不重复写入，不覆盖原快照。
  global.wx.removeStorageSync = remove;
  let archiveWrites = 0;
  global.wx.setStorageSync = (key, value) => {
    if (key === ARCHIVE_KEY) archiveWrites += 1;
    return set(key, value);
  };
  page.finishFailedDraft();
  env.modals[3].success({ confirm: true });
  assert.equal(page.data.draftFinished, true);
  assert.equal(archiveWrites, 0, '同编号同快照不重复写');
  assert.deepEqual(archiveEntries(env)[saved.requestId], first, '不覆盖已保留快照');
  assert.equal(env.drafts.has(DRAFT_KEY), false);
  global.wx.setStorageSync = set;
});

test('D 竞争：双击只开一次确认，两页只允许一页结束，旧页不再发送也不复活原编号', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const baseRaw = env.drafts.get(DRAFT_KEY);
  const second = await openRecordPage(env, ids);
  assert.equal(second.requestId, saved.requestId, '两页恢复同一笔');

  page.finishFailedDraft();
  page.finishFailedDraft();
  assert.equal(env.modals.length, 1, '双击只开一个确认框');
  second.finishFailedDraft();
  assert.equal(env.modals.length, 2);

  env.modals[0].success({ confirm: true });
  assert.equal(page.data.draftFinished, true);
  env.modals[1].success({ confirm: true });
  // 同一笔已被第一页结束：第二页只报告「已完成」，不写任何存储、不产生第二份快照、
  // 也不重新解除别的东西（RELEASED 幂等）。
  assert.equal(second.data.draftFinished, true, '第二页只报告已完成');
  assert.match(second.data.draftNotice, /已核对完成/);
  assert.equal(Object.keys(archiveEntries(env)).length, 1, '只写一份快照');

  assert.equal(env.drafts.has(DRAFT_KEY), false);
  assert.throws(() => draftMod.save(JSON.parse(baseRaw)),
    error => error && error.code === 'DRAFT_ARCHIVED');
  assert.equal(draftMod.markPublishSent(saved.requestId, { requestId: saved.requestId }), false);
  assert.equal(draftMod.finish(saved.requestId, { state: 'failed' }), false);

  const calls = env.calls.length;
  await second.submit();
  await wait(20);
  assert.equal(env.calls.length, calls, '旧页不得再发起任何云调用');
  assert.match(second.data.submitError, /已结束/);
  assert.equal(env.drafts.has(DRAFT_KEY), false, '旧页提交不得复活原编号');
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
});

test('D 确认期间草稿或页面变化：拒绝结束，不覆盖新草稿、不写快照、零发送', async () => {
  const env = setup(); const ids = await seed(env);
  const { page } = await failedBeforePublish(env, ids);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const baseRaw = env.drafts.get(DRAFT_KEY);

  // 一、确认期间本机换成了新一笔：旧页的确认不得覆盖新草稿。
  page.finishFailedDraft();
  const fresh = { ...JSON.parse(baseRaw), requestId: 'req-synthetic-next-pen', publishSent: false };
  assert.doesNotThrow(() => draftMod.save(fresh));
  env.modals[0].success({ confirm: true });
  assert.equal(page.data.draftFinished, false);
  assert.match(page.data.submitError, /已不是当前这一笔/);
  assert.equal(env.drafts.get(DRAFT_KEY), JSON.stringify(fresh), '新草稿不被覆盖');
  assert.equal(archiveRaw(env), '');

  // 二、确认期间离页：失效页回调零 setData、整份 data 不变、零持久写、零新增请求。
  env.drafts.set(DRAFT_KEY, baseRaw);
  page.finishFailedDraft();
  const dataBefore = JSON.stringify(page.data);
  let setDataCalls = 0;
  const rawSetData = page.setData;
  page.setData = function (values) { setDataCalls += 1; return rawSetData.call(this, values); };
  page.onUnload();
  const calls = env.calls.length;
  env.modals[1].success({ confirm: true });
  assert.equal(setDataCalls, 0, '离页后不得再写页面');
  assert.equal(JSON.stringify(page.data), dataBefore, '整份 data 不变');
  assert.equal(env.drafts.get(DRAFT_KEY), baseRaw);
  assert.equal(archiveRaw(env), '');
  assert.equal(env.calls.length, calls);
  page.setData = rawSetData;

  // 三、确认期间已开始提交：拒绝结束，草稿与在途状态都不被动到。
  env.drafts.set(DRAFT_KEY, baseRaw);
  const other = await openRecordPage(env, ids);
  other.finishFailedDraft();
  other.setData({ saving: true });
  env.modals[2].success({ confirm: true });
  assert.equal(other.data.draftFinished, false);
  assert.match(other.data.submitError, /已开始新的操作/);
  assert.equal(env.drafts.get(DRAFT_KEY), baseRaw);
  assert.equal(archiveRaw(env), '');
});

test('E 在途上传与发布已发送：都不可结束，原有链路不被改变', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  env.holdAction('prepareSiteMediaUpload');
  const pending = page.submit();
  for (let i = 0; i < 30 && !env.held(); i++) await wait(5);
  assert.equal(env.held(), true);
  // 磁盘此时是 uploading：另一页恢复同一笔也不能结束（同请求在途）。
  const other = await openRecordPage(env, ids);
  assert.equal(other.requestId, page.requestId);
  assert.equal(other.data.canFinishDraft, false);
  const modals = env.modals.length;
  other.finishFailedDraft();
  assert.equal(env.modals.length, modals, '在途上传不可结束');
  assert.equal(archiveRaw(env), '');
  env.release();
  await pending; await wait(150);
  assert.equal(page.completed, true, '原上传与发布链路不受影响');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  assert.equal(archiveRaw(env), '', '结束动作未被触发');
  // 已发布终态：不是失败草稿，不可结束。
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published');
  const after = await openRecordPage(env, ids);
  assert.equal(after.data.canFinishDraft, false);
  const modals2 = env.modals.length;
  after.finishFailedDraft();
  assert.equal(env.modals.length, modals2);
  assert.equal(archiveRaw(env), '');
});

test('E 发布已发送未决：不满足结束条件，原编号与原负载保持锁定并可同号核对', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  env.dropPublishOnce();
  await page.submit(); await wait(80);
  const saved = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(saved.state, 'unknown');
  assert.equal(saved.publishSent, true);
  assert.equal(page.data.canFinishDraft, false, '未决草稿不出现结束入口');
  const modals = env.modals.length;
  page.finishFailedDraft();
  assert.equal(env.modals.length, modals, '不得为未决草稿弹确认');
  assert.deepEqual(JSON.parse(env.drafts.get(DRAFT_KEY)), saved, '未决草稿原样保留');
  assert.equal(archiveRaw(env), '');
  assert.equal(page.data.draftLocked, true);
  // 既有同号核对链路仍可用：结束入口没有接管未决请求。
  await page.submit(); await wait(120);
  assert.equal(page.completed, true);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
});

test('F 页面与边界：文案不称云端删除或发布成功，结束动作无相机/云请求，不输出内部编号', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  const wxml = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/record/record.wxml'), 'utf8');
  assert.ok(wxml.includes('结束本机失败草稿'), '入口文案');
  // 只核对本机结束卡片自身的文案：不得声称云端已删除或发布成功。
  const cardStart = wxml.indexOf('本机失败草稿');
  const cardEnd = wxml.indexOf('结束本机失败草稿</button>');
  assert.ok(cardStart > 0 && cardEnd > cardStart);
  const card = wxml.slice(cardStart, cardEnd);
  assert.ok(card.includes('云端旧意图与已上传文件不会删除'));
  assert.ok(card.includes('不等于云端已删除'), '必须明确本机快照不等于云端已删除');
  assert.ok(!card.includes('发布成功'), '结束卡片不得出现发布成功字样');

  const source = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/record/record.js'), 'utf8');
  const start = source.indexOf('===== 本机结束失败草稿');
  // 结束段落边界按方法名前缀定位：setMedia 的形参可能增补，不影响段落范围。
  const end = source.indexOf('  setMedia(media');
  assert.ok(start > 0 && end > start);
  const section = source.slice(start, end);
  assert.equal(section.includes('wx.cloud'), false, '结束段落不得直接云调用');
  assert.equal(section.includes('chooseMedia'), false, '结束段落不得请求相机');
  assert.equal(section.includes('siteClient.checkEntry'), true, '只允许复用入口门槛校验');
  for (const forbidden of ['prepareUpload', 'confirmUpload', 'uploadResult', 'mediaAccess', 'siteClient.publish'])
    assert.equal(section.includes(forbidden), false, '结束段落不得出现 ' + forbidden);

  page.finishFailedDraft();
  env.modals[0].success({ confirm: true });
  assert.match(page.data.draftNotice, /云端旧意图未删除/);
  assert.equal(page.data.draftNotice.includes(saved.requestId), false, '不得回显原编号');
  assert.equal(page.data.draftNotice.includes(TARGET_ENV), false, '不得回显环境编号');
  assert.equal(page.data.draftNotice.includes(ids.projectId), false, '不得回显项目内部编号');
  assert.equal(page.data.draftNotice.includes(ids.workerUserId), false, '不得回显账号编号');
  assert.equal(env.ui.filter(row => row.type === 'preview').length, 0);
  assert.equal(env.ui.filter(row => row.type === 'navigate').length, 0);
  assert.equal(env.ui.filter(row => row.type === 'toast').length, 0);
});

// ==================== 第26组：R1 跨页在途 / R2 解除与归档核验 / R3 迟到回调 ====================
// 依据 docs/Codex复核-失败草稿本机结束e189466-20261114.md §2–§4：
// 全部穿过真实 Page/草稿模块/客户端/两处理器，只替 wx 存储、确认弹窗、网络与检测边界。
const RUNTIME_KEY = 'site.record.draft.runtime.v1';

function runtimeOf(env) {
  const raw = env.drafts.get(RUNTIME_KEY);
  return raw ? JSON.parse(raw) : null;
}
// 由原流程得到 failed + 一个 uploaded 行：上传完成、确认阶段的检测被拒。
async function failedWithUploadedRow(env, ids) {
  const page = await openRecordPage(env, ids);
  page.setData({ location: '厨房', note: '虚构测试：上传已完成待确认' });
  await page.capture({ currentTarget: { dataset: { type: 'video' } } });
  await wait(5);
  env.boundaries.detectFailOnce = true;
  await page.submit();
  await wait(80);
  const saved = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(saved.state, 'failed', '检测拒绝属发布前可修复失败');
  assert.equal(saved.publishSent, false);
  assert.equal(saved.uploads.length, 1);
  assert.equal(saved.uploads[0].status, 'uploaded', '上传已完成，停在待确认');
  return { page, saved };
}
// 同时挂起多个 getSiteMediaUploadResult 响应，按需逐个放行（模拟两页各自在途）。
function holdUploadResults() {
  const original = global.wx.cloud.callFunction;
  const waiters = [];
  global.wx.cloud.callFunction = args => {
    if (args.data.action !== 'getSiteMediaUploadResult') return original(args);
    return new Promise((resolve, reject) => { waiters.push({ resolve, reject, args }); });
  };
  return {
    count: () => waiters.length,
    // 合成传输超时：客户端归类为「结果未知」，走可修复失败分支。
    fail: index => waiters[index].reject(Object.assign(new Error('request timeout'), { code: 'TIMEOUT' })),
    settle: index => original(waiters[index].args).then(waiters[index].resolve, waiters[index].reject),
    restore: () => { global.wx.cloud.callFunction = original; }
  };
}

test('R1-a 两页同号在途：A 失败后 B 仍在途时不得结束；B 结束后再结束才成功', async () => {
  const env = setup(); const ids = await seed(env);
  const { saved } = await failedWithUploadedRow(env, ids);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const scope = { envId: TARGET_ENV, userId: ids.workerUserId, projectId: ids.projectId };
  const pageA = await openRecordPage(env, ids);
  const pageB = await openRecordPage(env, ids);
  assert.equal(pageA.requestId, saved.requestId);
  assert.equal(pageB.requestId, saved.requestId);

  const hold = holdUploadResults();
  const runA = pageA.submit();
  const runB = pageB.submit();
  for (let i = 0; i < 40 && hold.count() < 2; i++) await wait(5);
  assert.equal(hold.count(), 2, '两页各自的结果核对都在途');
  hold.fail(0);            // A：合成超时，原 catch 把磁盘写为 failed
  await runA;
  const hmm = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(hmm.state, 'failed');
  assert.equal(hmm.uploads.length, 1);
  assert.equal(hmm.uploads[0].status, 'uploaded');
  assert.equal(hmm.live.length, 1, '只剩 B 的未过期占位');

  // A 此时试图结束：必须被同请求在途占位拦住（不能只看磁盘 failed 或本页 saving）。
  const rawBefore = env.drafts.get(DRAFT_KEY);
  const calls = env.calls.length;
  const modals = env.modals.length;
  pageA.finishFailedDraft();
  assert.equal(env.modals.length, modals, '在途期间不得弹确认');
  assert.match(pageA.data.submitError, /仍在其他页面进行中/);
  assert.equal(env.drafts.get(DRAFT_KEY), rawBefore, '磁盘原字节不变');
  assert.equal(archiveRaw(env), '', '不得写快照');
  assert.equal(env.calls.length, calls, '零新增调用');
  const direct = draftMod.finishLocal(scope, saved.requestId);
  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'DRAFT_IN_FLIGHT', '方法级同样拒绝');
  assert.equal(env.drafts.get(DRAFT_KEY), rawBefore);

  // 放行 B：它按原意图继续确认并发布，占位随流程结束自动释放。
  hold.settle(1);
  await runB; await wait(150);
  hold.restore();
  assert.equal(pageB.completed, true);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published');
  assert.equal(Object.values(env.db.data.site_records).length, 1);

  // 已发布终态不可再结束。
  const m2 = env.modals.length;
  pageA.finishFailedDraft();
  assert.equal(env.modals.length, m2);
  assert.equal(archiveRaw(env), '');
});

test('R1-b 持久在途占位不因实例重建失效：换实例仍拒绝结束，直到该请求自己结束', async () => {
  const env = setup(); const ids = await seed(env);
  const { saved } = await failedWithUploadedRow(env, ids);
  const pageA = await openRecordPage(env, ids);
  const pageB = await openRecordPage(env, ids);
  const hold = holdUploadResults();
  const runA = pageA.submit();
  const runB = pageB.submit();
  for (let i = 0; i < 40 && hold.count() < 2; i++) await wait(5);
  assert.equal(hold.count(), 2);
  hold.fail(0);
  await runA;
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'failed');

  // 一、把占位时间回拨 10 分钟：设备时钟前进不能证明已发出的请求结束，仍必须拒绝结束。
  const disk = JSON.parse(env.drafts.get(DRAFT_KEY));
  disk.live = disk.live.map(item => ({ ...item, at: Date.now() - 10 * 60 * 1000 }));
  env.drafts.set(DRAFT_KEY, JSON.stringify(disk));
  const rawAfterClock = env.drafts.get(DRAFT_KEY);
  const modalsBefore = env.modals.length;
  pageA.finishFailedDraft();
  assert.equal(env.modals.length, modalsBefore, '时钟前进不得放行结束');
  assert.match(pageA.data.submitError, /仍在其他页面进行中/);
  assert.equal(env.drafts.get(DRAFT_KEY), rawAfterClock, '磁盘原字节不变');
  assert.equal(archiveRaw(env), '', '不得归档');

  // 二、模块重建（新实例）：持久占位仍在 → 仍必须拒绝结束。
  // 旧前端不再回调不等于已交给传输的请求结束；不能换实例就当作没有在途。
  resetModules();
  pageA.onUnload();
  const pageC = await openRecordPage(env, ids);
  assert.equal(pageC.requestId, saved.requestId);
  assert.equal(pageC.data.draftFinished, false);
  assert.equal(pageC.data.canFinishDraft, false, '持久占位不因实例重建而失效');
  const calls = env.calls.length;
  const formal = env.boundaries.writeFinalCalls.length;
  pageC.finishFailedDraft();
  assert.equal(env.modals.length, modalsBefore, '换实例也不得弹确认');
  assert.match(pageC.data.submitError, /仍在其他页面进行中/);
  assert.equal(env.drafts.get(DRAFT_KEY), rawAfterClock, '磁盘原字节不变');
  assert.equal(archiveRaw(env), '', '不得归档');
  assert.equal(env.calls.length, calls, '零新增调用');
  assert.equal(env.boundaries.writeFinalCalls.length, formal, '零新增正式写');
  const draftNow = require('../miniprogram/utils/site-record-draft');
  assert.equal(draftNow.finishLocal({ envId: TARGET_ENV, userId: ids.workerUserId,
    projectId: ids.projectId }, saved.requestId).code, 'DRAFT_IN_FLIGHT', '方法级同样拒绝');

  // 三、只有该请求自己结束（B 收尾）后占位才消失，此时才能结束。
  hold.fail(1);
  await runB; await wait(80);
  hold.restore();
  const settled = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(settled.state, 'failed');
  assert.deepEqual(settled.live, [], '占位由该请求自己的收尾释放');
  pageC.finishFailedDraft();
  assert.equal(env.modals.length, modalsBefore + 1);
  env.modals[modalsBefore].success({ confirm: true });
  assert.equal(pageC.data.draftFinished, true);
  assert.equal(env.drafts.has(DRAFT_KEY), false);
  assert.ok(archiveEntries(env)[saved.requestId], '快照已保留');
  assert.equal(env.calls.length, calls, '结束动作零云调用');
  assert.equal(env.boundaries.writeFinalCalls.length, formal, '结束动作零正式写');
});

test('R2-a 解除后回读失败：留下持久标记，重建后不得静默开新笔，须再确认完成核对', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  const get = global.wx.getStorageSync;
  const remove = global.wx.removeStorageSync;
  let armed = false;
  global.wx.removeStorageSync = key => { remove(key); if (key === DRAFT_KEY) armed = true; };
  global.wx.getStorageSync = key => {
    if (armed && key === DRAFT_KEY) { armed = false; throw new Error('synthetic EIO'); }
    return get(key);
  };

  page.finishFailedDraft();
  env.modals[0].success({ confirm: true });
  assert.equal(page.data.draftFinished, false, '未确认解除不得报告完成');
  assert.match(page.data.submitError, /未确认清空/);
  assert.equal(env.drafts.has(DRAFT_KEY), false, '解除确实已发生，但未确认');
  assert.ok(archiveEntries(env)[saved.requestId], '快照必须存在');
  assert.ok(runtimeOf(env).release, '解除未确认必须留下持久事实');
  assert.equal(runtimeOf(env).release.requestId, saved.requestId);
  global.wx.getStorageSync = get;

  // 重建真实页面：识别到未确认解除，可结束，但不允许静默开始新笔。
  page.onUnload();
  const rebuilt = await openRecordPage(env, ids);
  assert.equal(rebuilt.data.canFinishDraft, true);
  assert.match(rebuilt.data.draftNotice, /未确认完成/);
  const calls = env.calls.length;
  rebuilt.setData({ location: '厨房', note: '虚构测试：新一笔' });
  await rebuilt.capture({ currentTarget: { dataset: { type: 'video' } } });
  await rebuilt.submit();
  await wait(40);
  assert.equal(env.calls.length, calls, '未确认解除期间不得发任何云请求');
  assert.match(rebuilt.data.submitError, /尚未确认完成|已在本机结束/);
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  assert.equal(env.drafts.has(DRAFT_KEY), false);

  // 用户再次确认：只按已保存快照完成核对，不重发业务。
  rebuilt.finishFailedDraft();
  assert.match(env.modals[1].title, /完成上次未确认的结束/);
  env.modals[1].success({ confirm: true });
  assert.equal(rebuilt.data.draftFinished, true);
  assert.equal(runtimeOf(env).release.phase, 'RELEASED', '解除已完成并留下可核对事实');
  assert.equal(env.calls.length, calls, '核对动作零云调用');
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);

  // 完成后新笔可正常保存与发布。
  const next = await openRecordPage(env, ids);
  assert.notEqual(next.requestId, saved.requestId);
  await fillAndCapture(next, 'image', 3);
  await next.submit(); await wait(120);
  assert.equal(next.completed, true);
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  assert.equal(archiveEntries(env)[saved.requestId].requestId, saved.requestId, '旧快照仍在');
});

test('R2-b 追加不改历史；回读丢旧条目必须阻断且不解除当前草稿', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const scope = { envId: TARGET_ENV, userId: ids.workerUserId, projectId: ids.projectId };
  const template = JSON.parse(env.drafts.get(DRAFT_KEY));

  // 先正常归档两笔历史（合成 draft，走同一真实模块）。
  const historyIds = ['req-history-one', 'req-history-two'];
  for (const requestId of historyIds) {
    assert.doesNotThrow(() => draftMod.save({ ...template, requestId, live: [] }));
    const out = draftMod.finishLocal(scope, requestId);
    assert.equal(out.ok, true, requestId + ' 归档成功');
  }
  const beforeAppend = JSON.parse(env.drafts.get(ARCHIVE_KEY)).entries;
  assert.equal(Object.keys(beforeAppend).length, 2);
  const snapshotA = JSON.stringify(beforeAppend[historyIds[0]]);
  const snapshotB = JSON.stringify(beforeAppend[historyIds[1]]);

  // 第三笔正常追加：旧条目字节不变（先把本页原草稿放回当前槽）。
  assert.doesNotThrow(() => draftMod.save({ ...template, live: [] }));
  page.finishFailedDraft();
  env.modals[0].success({ confirm: true });
  assert.equal(page.data.draftFinished, true);
  const afterAppend = JSON.parse(env.drafts.get(ARCHIVE_KEY)).entries;
  assert.equal(Object.keys(afterAppend).length, 3);
  assert.equal(JSON.stringify(afterAppend[historyIds[0]]), snapshotA, '历史快照一不得改动');
  assert.equal(JSON.stringify(afterAppend[historyIds[1]]), snapshotB, '历史快照二不得改动');
  assert.ok(afterAppend[saved.requestId]);

  // 回读丢失旧条目（存储边界只留新增行）：必须失败、不解除、不报告完成。
  const env2 = setup(); const ids2 = await seed(env2);
  const draftMod2 = require('../miniprogram/utils/site-record-draft');
  const scope2 = { envId: TARGET_ENV, userId: ids2.workerUserId, projectId: ids2.projectId };
  const { page: page2 } = await failedBeforePublish(env2, ids2);
  const template2 = JSON.parse(env2.drafts.get(DRAFT_KEY));
  for (const requestId of historyIds) {
    draftMod2.save({ ...template2, requestId, live: [] });
    assert.equal(draftMod2.finishLocal(scope2, requestId).ok, true);
  }
  const set = global.wx.setStorageSync;
  global.wx.setStorageSync = (key, value) => {
    if (key !== ARCHIVE_KEY) return set(key, value);
    const parsed = JSON.parse(value);
    const keys = Object.keys(parsed.entries).sort();
    const victim = keys.find(name => name !== page2.requestId);
    delete parsed.entries[victim];
    return set(key, JSON.stringify(parsed));
  };
  assert.doesNotThrow(() => draftMod2.save({ ...template2, live: [] }));
  const rawBefore = env2.drafts.get(DRAFT_KEY);
  page2.finishFailedDraft();
  env2.modals[0].success({ confirm: true });
  global.wx.setStorageSync = set;
  assert.equal(page2.data.draftFinished, false, '回读不一致不得报告完成');
  assert.match(page2.data.submitError, /归档与其他历史快照不一致/);
  assert.equal(env2.drafts.get(DRAFT_KEY), rawBefore, '当前草稿不得解除');
  const guard = runtimeOf(env2).guard;
  assert.ok(guard, '覆盖整表之前落盘的核验依据必须仍在');
  assert.equal(guard.adding, page2.requestId);
  assert.deepEqual(Object.keys(guard.entries).sort(), historyIds.slice().sort(), '依据保留写入前的完整旧表');
  assert.equal(runtimeOf(env2).release, null, '不得留下解除标记');
});

test('R3 迟到回调：离页后 success/fail 零 setData、零写、零请求；活动页仍提示', async () => {
  const env = setup(); const ids = await seed(env);
  const { page } = await failedBeforePublish(env, ids);
  const rawBefore = env.drafts.get(DRAFT_KEY);
  const calls = env.calls.length;
  const setDataSpy = target => {
    let count = 0;
    const raw = target.setData;
    target.setData = function (values) { count += 1; return raw.call(this, values); };
    return { count: () => count, restore: () => { target.setData = raw; } };
  };

  // 一、离页后 success(confirm=true)：不得写页面、不得持久写、不得解除任何占用。
  page.finishFailedDraft();
  const dataBefore = JSON.stringify(page.data);
  let spy = setDataSpy(page);
  page.onUnload();
  env.modals[0].success({ confirm: true });
  assert.equal(spy.count(), 0, '离页后确认回调零 setData');
  assert.equal(JSON.stringify(page.data), dataBefore, '整份 data 不变');
  assert.equal(env.drafts.get(DRAFT_KEY), rawBefore);
  assert.equal(archiveRaw(env), '');
  assert.equal(env.calls.length, calls);
  spy.restore();

  // 二、离页后 success(confirm=false)：同样零 setData。
  const page2 = await openRecordPage(env, ids);
  page2.finishFailedDraft();
  const data2 = JSON.stringify(page2.data);
  spy = setDataSpy(page2);
  page2.onUnload();
  env.modals[1].success({ confirm: false });
  assert.equal(spy.count(), 0);
  assert.equal(JSON.stringify(page2.data), data2);
  assert.equal(env.drafts.get(DRAFT_KEY), rawBefore);
  spy.restore();

  // 三、离页后 fail 回调：零 setData，且不解除新任务的占用。
  const page3 = await openRecordPage(env, ids);
  page3.finishFailedDraft();
  const data3 = JSON.stringify(page3.data);
  spy = setDataSpy(page3);
  page3.onUnload();
  env.modals[2].fail({ errMsg: 'showModal:fail' });
  assert.equal(spy.count(), 0, '离页后失败回调零 setData');
  assert.equal(JSON.stringify(page3.data), data3);
  assert.equal(page3.finishing, false, '只收本实例忙标志');
  spy.restore();

  // 四、活动页确认窗口打不开：正常给出提示，不写盘。
  const page4 = await openRecordPage(env, ids);
  const showModal = global.wx.showModal;
  global.wx.showModal = () => { throw new Error('synthetic modal failure'); };
  page4.finishFailedDraft();
  global.wx.showModal = showModal;
  assert.match(page4.data.submitError, /未能打开/);
  assert.equal(page4.data.draftFinished, false);
  assert.equal(env.drafts.get(DRAFT_KEY), rawBefore);
});

test('R2-a2 解除标记的写入与回读窗口：任一失败都不得解除或报告完成', async () => {
  // 一、解除标记写入失败：不得开始解除（归档依据此时已核对并清除）。
  {
    const env = setup(); const ids = await seed(env);
    const { page } = await failedBeforePublish(env, ids);
    const baseRaw = env.drafts.get(DRAFT_KEY);
    const set = global.wx.setStorageSync;
    global.wx.setStorageSync = (key, value) => {
      if (key === RUNTIME_KEY && JSON.parse(value).release) throw new Error('synthetic runtime write failure');
      return set(key, value);
    };
    page.finishFailedDraft();
    env.modals[0].success({ confirm: true });
    global.wx.setStorageSync = set;
    assert.equal(page.data.draftFinished, false);
    assert.match(page.data.submitError, /解除标记未能保存/);
    assert.equal(env.drafts.get(DRAFT_KEY), baseRaw, '草稿不得被解除');
    assert.equal((runtimeOf(env) || {}).release || null, null);
    assert.equal((runtimeOf(env) || {}).guard || null, null, '归档依据已核对并清除');
  }
  // 二、解除标记回读不一致（写入落成空标记）：不得继续解除。
  {
    const env = setup(); const ids = await seed(env);
    const { page } = await failedBeforePublish(env, ids);
    const baseRaw = env.drafts.get(DRAFT_KEY);
    const set = global.wx.setStorageSync;
    global.wx.setStorageSync = (key, value) => {
      if (key !== RUNTIME_KEY) return set(key, value);
      const parsed = JSON.parse(value);
      if (parsed.release) parsed.release = null; // 只吞掉解除标记，保留归档依据语义
      return set(key, JSON.stringify(parsed));
    };
    page.finishFailedDraft();
    env.modals[0].success({ confirm: true });
    global.wx.setStorageSync = set;
    assert.equal(page.data.draftFinished, false);
    assert.match(page.data.submitError, /解除标记回读不一致/);
    assert.equal(env.drafts.get(DRAFT_KEY), baseRaw);
  }
  // 三、最后一步「推进到 RELEASED」未生效（回读仍是 REMOVING）：不得报告完成，
  // 必须退回未确认状态；重建后不能静默开新笔，须再次确认核对。
  {
    const env = setup(); const ids = await seed(env);
    const { page, saved } = await failedBeforePublish(env, ids);
    const set = global.wx.setStorageSync;
    global.wx.setStorageSync = (key, value) => {
      if (key !== RUNTIME_KEY) return set(key, value);
      const parsed = JSON.parse(value);
      // 只吞掉「推进到 RELEASED」的写入：落成 REMOVING，模拟最后一步未生效。
      if (parsed.release && parsed.release.phase === 'RELEASED') {
        return set(key, JSON.stringify({ ...parsed, release: { ...parsed.release, phase: 'REMOVING' } }));
      }
      return set(key, value);
    };
    page.finishFailedDraft();
    env.modals[0].success({ confirm: true });
    global.wx.setStorageSync = set;
    assert.equal(page.data.draftFinished, false, '最后一步未确认不得报告完成');
    assert.match(page.data.submitError, /已退回未确认状态/);
    assert.equal(env.drafts.has(DRAFT_KEY), false, '解除本身已发生');
    const marker = runtimeOf(env).release;
    assert.equal(marker.phase, 'REMOVING', '必须退回未确认，供重建识别');
    assert.equal(marker.requestId, saved.requestId);
    assert.ok(archiveEntries(env)[saved.requestId]);

    // 重建：不得静默开新笔；再次确认后按原快照完成核对。
    page.onUnload();
    const rebuilt = await openRecordPage(env, ids);
    assert.equal(rebuilt.data.canFinishDraft, true);
    assert.match(rebuilt.data.draftNotice, /未确认完成/);
    assert.equal(rebuilt.requestId, saved.requestId, '恢复绑定原编号');
    const calls = env.calls.length;
    rebuilt.setData({ location: '厨房', note: '虚构测试：不该发出' });
    await rebuilt.capture({ currentTarget: { dataset: { type: 'video' } } });
    await rebuilt.submit();
    await wait(40);
    assert.equal(env.calls.length, calls, '未确认解除期间零云请求');
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0);

    rebuilt.finishFailedDraft();
    assert.match(env.modals[1].title, /完成上次未确认的结束/);
    env.modals[1].success({ confirm: true });
    assert.equal(rebuilt.data.draftFinished, true, '再次核对后完成');
    assert.equal(runtimeOf(env).release.phase, 'RELEASED');
    assert.equal(env.calls.length, calls, '核对动作零云调用');
  }
});

// ==================== 第27组：R1-c / R2-c / R2-d / R2-e ====================
// 依据 docs/Codex复核-失败草稿返修2e3e8ab-20261114.md §2–§5：
// 时钟前进不放行、最后一步写入的回读窗口、再次点击不得跳过整表核验、恢复必须绑定原编号与快照。
function holdByAction(budget) {
  const original = global.wx.cloud.callFunction;
  const held = [];
  const left = { ...budget };
  global.wx.cloud.callFunction = args => {
    const action = args.data.action;
    if (left[action] > 0) {
      left[action] -= 1;
      return new Promise((resolve, reject) => held.push({ action, resolve, reject, args }));
    }
    return original(args);
  };
  return {
    held,
    of: action => held.filter(item => item.action === action),
    fail: item => item.reject(Object.assign(new Error('request timeout'), { code: 'TIMEOUT' })),
    settle: item => original(item.args).then(item.resolve, item.reject),
    restore: () => { global.wx.cloud.callFunction = original; }
  };
}
// 造出「槽已空 + REMOVING 标记」：移除成功但紧接着的回读失败。
async function releasedPending(env, ids) {
  const { page, saved } = await failedBeforePublish(env, ids);
  const get = global.wx.getStorageSync;
  const remove = global.wx.removeStorageSync;
  let armed = false;
  global.wx.removeStorageSync = key => { remove(key); if (key === DRAFT_KEY) armed = true; };
  global.wx.getStorageSync = key => {
    if (armed && key === DRAFT_KEY) { armed = false; throw new Error('synthetic EIO'); }
    return get(key);
  };
  page.finishFailedDraft();
  env.modals[0].success({ confirm: true });
  global.wx.getStorageSync = get;
  global.wx.removeStorageSync = remove;
  assert.equal(page.data.draftFinished, false);
  assert.equal(env.drafts.has(DRAFT_KEY), false);
  assert.equal(runtimeOf(env).release.phase, 'REMOVING');
  page.onUnload();
  return { page, saved };
}

test('R1-c 确认已发出仍挂起：时钟前进也不得结束，结束时归档/槽/调用全不变', async () => {
  const env = setup(); const ids = await seed(env);
  const { saved } = await failedWithUploadedRow(env, ids);
  const pageA = await openRecordPage(env, ids);
  const pageB = await openRecordPage(env, ids);
  // A 的只读核对挂起；B 的只读核对正常返回后，其 confirm 已发出、交付挂起。
  const hold = holdByAction({ getSiteMediaUploadResult: 1, confirmSiteMediaUpload: 1 });
  const runA = pageA.submit();
  for (let i = 0; i < 40 && hold.of('getSiteMediaUploadResult').length < 1; i++) await wait(5);
  assert.equal(hold.of('getSiteMediaUploadResult').length, 1);
  const runB = pageB.submit();
  for (let i = 0; i < 40 && hold.of('confirmSiteMediaUpload').length < 1; i++) await wait(5);
  assert.equal(hold.of('confirmSiteMediaUpload').length, 1, 'B 的确认已发出、仍在途');

  // A 超时：原 catch 把磁盘写成 failed，B 仍在途（同实例占位）。
  hold.fail(hold.of('getSiteMediaUploadResult')[0]);
  await runA;
  const disk = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(disk.state, 'failed');
  assert.equal(disk.live.length, 1, '只剩 B 的占位');
  // 时钟前进 10 分钟（只改占位时间，不改阶段/编号）：仍不得放行结束。
  disk.live = disk.live.map(item => ({ ...item, at: Date.now() - 10 * 60 * 1000 }));
  env.drafts.set(DRAFT_KEY, JSON.stringify(disk));
  const rawBefore = env.drafts.get(DRAFT_KEY);
  const modals = env.modals.length;
  const calls = env.calls.length;
  const formal = env.boundaries.writeFinalCalls.length;
  pageA.finishFailedDraft();
  assert.equal(env.modals.length, modals, '时钟前进不得弹确认');
  assert.match(pageA.data.submitError, /仍在其他页面进行中/);
  assert.equal(env.drafts.get(DRAFT_KEY), rawBefore, '草稿字节不变');
  assert.equal(archiveRaw(env), '', '不得写快照');
  assert.equal(env.calls.length, calls, '零新增调用');
  assert.equal(env.boundaries.writeFinalCalls.length, formal, '零新增正式写');
  assert.equal(env.drafts.has(DRAFT_KEY), true);

  // 放行 B 已发出的确认：它按自己的流程完成（这不是结束后的追加）。
  hold.settle(hold.of('confirmSiteMediaUpload')[0]);
  await runB; await wait(160);
  hold.restore();
  assert.equal(pageB.completed, true, 'B 自己的请求正常完成');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  assert.equal(archiveRaw(env), '', 'B 完成时也没有触发归档');
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).state, 'published');
  assert.notEqual(pageA.data.draftFinished, true);
  assert.equal(saved.requestId, pageB.requestId);
});

test('R2-c 最后一步写入已生效但回读失败：退回未确认，重建不得静默开新笔', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  const set = global.wx.setStorageSync;
  const get = global.wx.getStorageSync;
  let armRead = false;
  global.wx.setStorageSync = (key, value) => {
    const out = set(key, value);
    if (key === RUNTIME_KEY) {
      const parsed = JSON.parse(value);
      if (parsed.release && parsed.release.phase === 'RELEASED') armRead = true;
    }
    return out;
  };
  global.wx.getStorageSync = key => {
    if (armRead && key === RUNTIME_KEY) { armRead = false; throw new Error('synthetic EIO'); }
    return get(key);
  };
  page.finishFailedDraft();
  env.modals[0].success({ confirm: true });
  global.wx.setStorageSync = set;
  global.wx.getStorageSync = get;

  assert.equal(page.data.draftFinished, false, '回读失败不得报告完成');
  assert.match(page.data.submitError, /已退回未确认状态/);
  assert.equal(env.drafts.has(DRAFT_KEY), false, '解除本身已发生');
  assert.equal(runtimeOf(env).release.phase, 'REMOVING', '必须退回未确认，而不是留在已完成');
  assert.ok(archiveEntries(env)[saved.requestId], '快照仍在');

  // 重建：识别未确认，拒绝新笔；再确认后才完成。
  const rebuilt = await openRecordPage(env, ids);
  assert.equal(rebuilt.data.canFinishDraft, true);
  assert.match(rebuilt.data.draftNotice, /未确认完成/);
  const calls = env.calls.length;
  rebuilt.setData({ location: '厨房', note: '虚构测试：不该发出' });
  await rebuilt.capture({ currentTarget: { dataset: { type: 'video' } } });
  await rebuilt.submit();
  await wait(40);
  assert.equal(env.calls.length, calls, '未确认期间零云请求');
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  rebuilt.finishFailedDraft();
  env.modals[1].success({ confirm: true });
  assert.equal(rebuilt.data.draftFinished, true);
  assert.equal(runtimeOf(env).release.phase, 'RELEASED');
  assert.equal(env.calls.length, calls);
});

test('R2-d 归档校验失败必须持续阻断：再次点击与重建都不跳过整表核验', async () => {
  const env = setup(); const ids = await seed(env);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const scope = { envId: TARGET_ENV, userId: ids.workerUserId, projectId: ids.projectId };
  const { page } = await failedBeforePublish(env, ids);
  const template = JSON.parse(env.drafts.get(DRAFT_KEY));
  // 先正常归档一笔历史。
  draftMod.save({ ...template, requestId: 'req-history-r2d', live: [] });
  assert.equal(draftMod.finishLocal(scope, 'req-history-r2d').ok, true);
  assert.doesNotThrow(() => draftMod.save({ ...template, live: [] }));
  const rawBefore = env.drafts.get(DRAFT_KEY);

  // 存储边界：写入时丢掉历史条目、只留新增行。
  const set = global.wx.setStorageSync;
  global.wx.setStorageSync = (key, value) => {
    if (key !== ARCHIVE_KEY) return set(key, value);
    const parsed = JSON.parse(value);
    const keys = Object.keys(parsed.entries).sort();
    delete parsed.entries[keys.find(name => name !== page.requestId)];
    return set(key, JSON.stringify(parsed));
  };
  page.finishFailedDraft();
  env.modals[0].success({ confirm: true });
  global.wx.setStorageSync = set;
  assert.equal(page.data.draftFinished, false);
  assert.match(page.data.submitError, /归档与其他历史快照不一致/);
  assert.equal(env.drafts.get(DRAFT_KEY), rawBefore);
  assert.ok(runtimeOf(env).guard, '必须留下覆盖整表之前的核验依据');

  // 恢复存储后再次点击：不得凭「本条已存在」跳过核验而成功。
  const modals = env.modals.length;
  const calls = env.calls.length;
  page.finishFailedDraft();
  assert.equal(env.modals.length, modals, '持续阻断，不再弹确认');
  assert.match(page.data.submitError, /归档核验不一致/);
  assert.equal(env.drafts.get(DRAFT_KEY), rawBefore, '草稿仍不得解除');
  const direct = draftMod.finishLocal(scope, page.requestId);
  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'DRAFT_ARCHIVE_INTEGRITY_FAILED');
  assert.equal(env.drafts.get(DRAFT_KEY), rawBefore);
  assert.equal(env.calls.length, calls);

  // 重建页面：不再提供结束入口，也不允许新笔。
  page.onUnload();
  const rebuilt = await openRecordPage(env, ids);
  assert.equal(rebuilt.data.canFinishDraft, false);
  const callsAfterRebuild = env.calls.length;
  rebuilt.setData({ location: '厨房', note: '虚构测试：不该发出' });
  await rebuilt.capture({ currentTarget: { dataset: { type: 'video' } } });
  await rebuilt.submit();
  await wait(40);
  assert.equal(env.calls.length, callsAfterRebuild, '零云请求');
  // 该编号已写入归档表（写入成功、只是整表校验失败），页面保存会先命中「已结束」阻断；两者都拒绝。
  assert.match(rebuilt.data.submitError, /归档核验不一致|已在本机结束/);
});

test('R2-e 恢复必须绑定原编号与完整快照：缺失/损坏/不可读/错号/错作用域均不完成', async () => {
  const cases = [
    ['快照缺失', env => { env.drafts.delete(ARCHIVE_KEY); }, /找不到这笔记录的本机快照/],
    ['快照损坏', env => { env.drafts.set(ARCHIVE_KEY, '{broken-archive'); }, /无法核对/],
    ['快照不可读', env => {
      const get = global.wx.getStorageSync;
      global.wx.getStorageSync = key => {
        if (key === ARCHIVE_KEY) throw new Error('synthetic EIO');
        return get(key);
      };
      return () => { global.wx.getStorageSync = get; };
    }, /无法核对/],
    ['快照错号', (env, saved) => {
      const parsed = JSON.parse(env.drafts.get(ARCHIVE_KEY));
      const entry = JSON.parse(JSON.stringify(parsed.entries[saved.requestId]));
      entry.requestId = 'req-synthetic-other-archive';
      entry.draft.requestId = 'req-synthetic-other-archive';
      parsed.entries = { 'req-synthetic-other-archive': entry };
      env.drafts.set(ARCHIVE_KEY, JSON.stringify(parsed));
    }, /找不到这笔记录的本机快照/]
  ];
  for (const [label, mutate, expected] of cases) {
    const env = setup(); const ids = await seed(env);
    const { saved } = await releasedPending(env, ids);
    const restore = mutate(env, saved) || null;
    const rebuilt = await openRecordPage(env, ids);
    assert.equal(rebuilt.requestId, saved.requestId, label + '：恢复绑定原编号');
    assert.equal(rebuilt.data.canFinishDraft, true, label);
    const calls = env.calls.length;
    rebuilt.finishFailedDraft();
    rebuilt.applyFinishDraft({ epoch: rebuilt.epoch, requestId: rebuilt.requestId,
      userId: ids.workerUserId, envId: TARGET_ENV, projectId: ids.projectId }, true);
    if (restore) restore();
    assert.equal(rebuilt.data.draftFinished, false, label + '：不得报告完成');
    assert.match(rebuilt.data.submitError, expected, label);
    assert.equal(runtimeOf(env).release.phase, 'REMOVING', label + '：不得清除解除标记');
    assert.equal(env.calls.length, calls, label + '：零云调用');
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0, label);
  }

  // 错作用域：标记属于别的项目，本页不展示，方法也不得完成或清标记。
  {
    const env = setup(); const ids = await seed(env);
    const { saved } = await releasedPending(env, ids);
    const runtime = runtimeOf(env);
    runtime.release.projectId = 'p-synthetic-other-project';
    env.drafts.set(RUNTIME_KEY, JSON.stringify(runtime));
    const rebuilt = await openRecordPage(env, ids);
    assert.equal(rebuilt.data.canFinishDraft, false, '错作用域不展示结束入口');
    const calls = env.calls.length;
    const modalsBefore = env.modals.length;
    rebuilt.finishFailedDraft();
    assert.equal(env.modals.length, modalsBefore, '不弹确认');
    const draftMod = require('../miniprogram/utils/site-record-draft');
    const direct = draftMod.finishLocal({ envId: TARGET_ENV, userId: ids.workerUserId,
      projectId: ids.projectId }, saved.requestId);
    assert.equal(direct.ok, false);
    assert.equal(runtimeOf(env).release.projectId, 'p-synthetic-other-project', '不得清除别的项目的标记');
    assert.equal(env.calls.length, calls);
  }
});

// ==================== 第28组：R1-d / R2-f / R2-g ====================
// 依据 docs/Codex复核-失败草稿返修06f9442-20261115.md §2–§4：
// 换实例不放弃持久占位、RELEASED 只是写入完成候选、整表写入前先落盘核验依据。
// 一、写 RELEASED 之后，本次调用剩余的 runtime 读取全部失败（含回退所需读取）。
function blockRuntimeReadsAfterRelease() {
  const set = global.wx.setStorageSync;
  const get = global.wx.getStorageSync;
  let blocked = false;
  global.wx.setStorageSync = (key, value) => {
    const out = set(key, value);
    if (key === RUNTIME_KEY) {
      const parsed = JSON.parse(value);
      if (parsed.release && parsed.release.phase === 'RELEASED') blocked = true;
    }
    return out;
  };
  global.wx.getStorageSync = key => {
    if (blocked && key === RUNTIME_KEY) throw new Error('synthetic EIO');
    return get(key);
  };
  return { restore: () => { global.wx.setStorageSync = set; global.wx.getStorageSync = get; } };
}
// 二、写 RELEASED 落成「内容略有不同」，且随后的回退写入直接失败。
function failRuntimeRollbackWrite() {
  const set = global.wx.setStorageSync;
  const get = global.wx.getStorageSync;
  let stage = 0;
  global.wx.setStorageSync = (key, value) => {
    if (key !== RUNTIME_KEY) return set(key, value);
    const parsed = JSON.parse(value);
    if (parsed.release && parsed.release.phase === 'RELEASED' && stage === 0) {
      stage = 1;
      const written = { ...parsed, release: { ...parsed.release, at: parsed.release.at + 1 } };
      return set(key, JSON.stringify(written));
    }
    if (parsed.release && parsed.release.phase === 'REMOVING' && stage === 1) {
      stage = 2;
      throw new Error('synthetic rollback write failure');
    }
    return set(key, value);
  };
  return { stage: () => stage, restore: () => { global.wx.setStorageSync = set; global.wx.getStorageSync = get; } };
}

test('R1-d 换实例不放弃持久占位：已发出的确认仍在途时拒绝结束且零新增', async () => {
  const env = setup(); const ids = await seed(env);
  const { saved } = await failedWithUploadedRow(env, ids);
  const pageA = await openRecordPage(env, ids);
  const pageB = await openRecordPage(env, ids);
  const hold = holdByAction({ getSiteMediaUploadResult: 1, confirmSiteMediaUpload: 1 });
  const runA = pageA.submit();
  for (let i = 0; i < 40 && hold.of('getSiteMediaUploadResult').length < 1; i++) await wait(5);
  assert.equal(hold.of('getSiteMediaUploadResult').length, 1);
  const runB = pageB.submit();
  for (let i = 0; i < 40 && hold.of('confirmSiteMediaUpload').length < 1; i++) await wait(5);
  assert.equal(hold.of('confirmSiteMediaUpload').length, 1, 'B 的确认已交给传输、结果未回');
  hold.fail(hold.of('getSiteMediaUploadResult')[0]);
  await runA;
  const disk = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(disk.state, 'failed');
  assert.equal(disk.live.length, 1, '只剩 B 的持久占位');
  const rawBefore = env.drafts.get(DRAFT_KEY);

  // 模块重建：旧实例已不可能再回调，但已发出的确认仍可能在服务端发生。
  resetModules();
  pageA.onUnload();
  const rebuilt = await openRecordPage(env, ids);
  assert.equal(rebuilt.requestId, saved.requestId);
  assert.equal(rebuilt.data.canFinishDraft, false, '不得因换实例而认为没有在途');
  const calls = env.calls.length;
  const formal = env.boundaries.writeFinalCalls.length;
  const modals = env.modals.length;
  rebuilt.finishFailedDraft();
  assert.equal(env.modals.length, modals, '不弹确认');
  assert.match(rebuilt.data.submitError, /仍在其他页面进行中/);
  assert.equal(env.drafts.get(DRAFT_KEY), rawBefore, '草稿与旧占位原字节不变');
  assert.equal(archiveRaw(env), '', '不得归档');
  assert.equal(env.calls.length, calls, '零新增调用');
  assert.equal(env.boundaries.writeFinalCalls.length, formal, '零新增正式写');
  const draftNow = require('../miniprogram/utils/site-record-draft');
  assert.equal(draftNow.finishLocal({ envId: TARGET_ENV, userId: ids.workerUserId,
    projectId: ids.projectId }, saved.requestId).code, 'DRAFT_IN_FLIGHT');

  // 放行早已发出的确认：它照旧在服务端发生（正式写 +1），证明确实不能当作已结束。
  hold.settle(hold.of('confirmSiteMediaUpload')[0]);
  await runB; await wait(160);
  hold.restore();
  assert.equal(env.boundaries.writeFinalCalls.length, formal + 1, '已发出的确认照样完成正式写');
  assert.equal(pageB.completed, true, 'B 自己的链路正常完成');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  assert.equal(archiveRaw(env), '', '全程没有归档');
  assert.equal(rebuilt.data.draftFinished, false);
});

test('R2-f 写 RELEASED 后持续读失败：正常结束与恢复核对两路径都不自动完成', async () => {
  // 一、正常结束路径（finishLocal）。
  {
    const env = setup(); const ids = await seed(env);
    const { page, saved } = await failedBeforePublish(env, ids);
    const block = blockRuntimeReadsAfterRelease();
    page.finishFailedDraft();
    env.modals[0].success({ confirm: true });
    block.restore();
    assert.equal(page.data.draftFinished, false, '回读与回退都失败时不得报告完成');
    assert.match(page.data.submitError, /无法退回/);
    assert.equal(env.drafts.has(DRAFT_KEY), false, '解除本身已发生');
    assert.equal(runtimeOf(env).release.phase, 'RELEASED', '磁盘停在写入完成候选');
    assert.ok(archiveEntries(env)[saved.requestId], '快照仍在');
    assert.equal(page.data.canFinishDraft, true, '仍保留人工核对入口');

    // 模块重建（新实例）：不得凭 RELEASED 自动当成「已核对完成」。
    page.onUnload();
    resetModules();
    const rebuilt = await openRecordPage(env, ids);
    assert.equal(rebuilt.requestId, saved.requestId, '恢复绑定原编号');
    assert.equal(rebuilt.data.draftFinished, false);
    assert.equal(rebuilt.data.canFinishDraft, true);
    assert.match(rebuilt.data.draftNotice, /完成状态未确认/);
    assert.ok(runtimeOf(env).release, '唯一待核对事实不得被自动清除');
    const calls = env.calls.length;
    rebuilt.setData({ location: '厨房', note: '虚构测试：不该发出' });
    await rebuilt.capture({ currentTarget: { dataset: { type: 'video' } } });
    await rebuilt.submit();
    await wait(40);
    assert.equal(env.calls.length, calls, '未确认期间零云请求');
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
    assert.match(rebuilt.data.submitError, /完成状态未确认|已在本机结束/);

    // 用户主动核对：只按原快照只读核对，完成后新笔才可新建并发布。
    rebuilt.finishFailedDraft();
    assert.match(env.modals[1].title, /完成上次未确认的结束/);
    env.modals[1].success({ confirm: true });
    assert.equal(rebuilt.data.draftFinished, true);
    assert.equal(env.calls.length, calls, '核对动作零云调用');
    const next = await openRecordPage(env, ids);
    assert.equal(runtimeOf(env).release, null, '核对完成后标记被清理');
    assert.notEqual(next.requestId, saved.requestId, '新笔使用新编号');
    await fillAndCapture(next, 'image', 3);
    await next.submit(); await wait(120);
    assert.equal(next.completed, true);
    assert.equal(Object.values(env.db.data.site_records).length, 1);
  }
  // 二、恢复核对路径（completeRelease）。
  {
    const env = setup(); const ids = await seed(env);
    const { saved } = await releasedPending(env, ids);
    const rebuilt = await openRecordPage(env, ids);
    assert.equal(rebuilt.data.canFinishDraft, true);
    const modals = env.modals.length;
    const block = blockRuntimeReadsAfterRelease();
    rebuilt.finishFailedDraft();
    env.modals[modals].success({ confirm: true });
    block.restore();
    assert.equal(rebuilt.data.draftFinished, false);
    assert.match(rebuilt.data.submitError, /无法退回/);
    assert.equal(runtimeOf(env).release.phase, 'RELEASED', '同样是写入完成候选');

    resetModules();
    rebuilt.onUnload();
    const again = await openRecordPage(env, ids);
    assert.equal(again.requestId, saved.requestId);
    assert.equal(again.data.canFinishDraft, true);
    assert.match(again.data.draftNotice, /完成状态未确认/);
    assert.equal(again.data.draftFinished, false);
    const calls = env.calls.length; // 只统计「核对」动作自身，不含打开页面的上下文读取
    again.finishFailedDraft();
    env.modals[modals + 1].success({ confirm: true });
    assert.equal(again.data.draftFinished, true, '用户主动核对后才完成');
    assert.equal(env.calls.length, calls, '零云调用');
    assert.equal(Object.values(env.db.data.site_records || {}).length, 0);
  }
});

test('R2-f2 写 RELEASED 后回退写失败：磁盘停在候选值，重建不自动完成', async () => {
  // 一、正常结束路径。
  {
    const env = setup(); const ids = await seed(env);
    const { page, saved } = await failedBeforePublish(env, ids);
    const failRollback = failRuntimeRollbackWrite();
    page.finishFailedDraft();
    env.modals[0].success({ confirm: true });
    assert.equal(failRollback.stage(), 2, '回退写入确实被拒绝');
    failRollback.restore();
    assert.equal(page.data.draftFinished, false);
    assert.match(page.data.submitError, /无法退回/);
    assert.equal(runtimeOf(env).release.phase, 'RELEASED');
    assert.deepEqual(env.drafts.has(DRAFT_KEY), false);

    page.onUnload();
    resetModules();
    const rebuilt = await openRecordPage(env, ids);
    assert.equal(rebuilt.requestId, saved.requestId);
    assert.equal(rebuilt.data.canFinishDraft, true);
    assert.match(rebuilt.data.draftNotice, /完成状态未确认/);
    assert.equal(rebuilt.data.draftFinished, false);
    const calls = env.calls.length;
    rebuilt.setData({ location: '厨房', note: '虚构测试：不该发出' });
    await rebuilt.capture({ currentTarget: { dataset: { type: 'video' } } });
    await rebuilt.submit();
    await wait(40);
    assert.equal(env.calls.length, calls);
    rebuilt.finishFailedDraft();
    env.modals[1].success({ confirm: true });
    assert.equal(rebuilt.data.draftFinished, true);
  }
  // 二、恢复核对路径。
  {
    const env = setup(); const ids = await seed(env);
    const { saved } = await releasedPending(env, ids);
    const rebuilt = await openRecordPage(env, ids);
    const modals = env.modals.length;
    const failRollback = failRuntimeRollbackWrite();
    rebuilt.finishFailedDraft();
    env.modals[modals].success({ confirm: true });
    assert.equal(failRollback.stage(), 2);
    failRollback.restore();
    assert.equal(rebuilt.data.draftFinished, false);
    assert.equal(runtimeOf(env).release.phase, 'RELEASED');
    resetModules();
    rebuilt.onUnload();
    const again = await openRecordPage(env, ids);
    assert.equal(again.requestId, saved.requestId);
    assert.equal(again.data.canFinishDraft, true);
    assert.equal(again.data.draftFinished, false);
    again.finishFailedDraft();
    env.modals[modals + 1].success({ confirm: true });
    assert.equal(again.data.draftFinished, true);
  }
});

test('R2-g 整表写入前先落盘依据：写坏或回读未知都不能靠再点一次或重建跳过核验', async () => {
  // 一、已知不一致（追加时存储边界丢掉历史条目）：依据仍在，重建后持续阻断且不重写旧表。
  {
    const env = setup(); const ids = await seed(env);
    const draftMod = require('../miniprogram/utils/site-record-draft');
    const scope = { envId: TARGET_ENV, userId: ids.workerUserId, projectId: ids.projectId };
    const { page } = await failedBeforePublish(env, ids);
    const template = JSON.parse(env.drafts.get(DRAFT_KEY));
    draftMod.save({ ...template, requestId: 'req-history-r2g', live: [] });
    assert.equal(draftMod.finishLocal(scope, 'req-history-r2g').ok, true);
    assert.doesNotThrow(() => draftMod.save({ ...template, live: [] }));
    const rawDraft = env.drafts.get(DRAFT_KEY);
    const set = global.wx.setStorageSync;
    global.wx.setStorageSync = (key, value) => {
      if (key !== ARCHIVE_KEY) return set(key, value);
      const parsed = JSON.parse(value);
      const keys = Object.keys(parsed.entries).sort();
      delete parsed.entries[keys.find(name => name !== page.requestId)];
      return set(key, JSON.stringify(parsed));
    };
    page.finishFailedDraft();
    env.modals[0].success({ confirm: true });
    global.wx.setStorageSync = set;
    assert.equal(page.data.draftFinished, false);
    assert.match(page.data.submitError, /归档与其他历史快照不一致/);
    const droppedRaw = env.drafts.get(ARCHIVE_KEY);
    assert.equal(JSON.parse(droppedRaw).entries['req-history-r2g'], undefined, '历史确实被存储边界丢弃');
    assert.ok(runtimeOf(env).guard, '写前依据必须仍在');
    assert.equal(runtimeOf(env).guard.adding, page.requestId);

    page.onUnload();
    resetModules();
    const rebuilt = await openRecordPage(env, ids);
    assert.equal(rebuilt.data.canFinishDraft, false, '不一致必须持续阻断');
    const calls = env.calls.length;
    const modals = env.modals.length;
    rebuilt.finishFailedDraft();
    assert.equal(env.modals.length, modals, '不再弹确认');
    assert.match(rebuilt.data.submitError, /归档核验不一致/);
    assert.equal(env.drafts.get(ARCHIVE_KEY), droppedRaw, '旧表不得被重写掩盖差异');
    assert.equal(env.drafts.get(DRAFT_KEY), rawDraft, '当前草稿不得解除');
    assert.equal(env.calls.length, calls, '零云调用');
    const mod = require('../miniprogram/utils/site-record-draft');
    const direct = mod.finishLocal(scope, page.requestId);
    assert.equal(direct.ok, false);
    assert.equal(direct.code, 'DRAFT_ARCHIVE_INTEGRITY_FAILED');
    assert.equal(env.drafts.get(ARCHIVE_KEY), droppedRaw, '方法入口同样不重写旧表');
  }
  // 二、首次回读不可用：整表已经写坏、回读又抛错，依据仍在 → 恢复后仍阻断。
  {
    const env = setup(); const ids = await seed(env);
    const draftMod = require('../miniprogram/utils/site-record-draft');
    const scope = { envId: TARGET_ENV, userId: ids.workerUserId, projectId: ids.projectId };
    const { page } = await failedBeforePublish(env, ids);
    const template = JSON.parse(env.drafts.get(DRAFT_KEY));
    draftMod.save({ ...template, requestId: 'req-history-r2g2', live: [] });
    assert.equal(draftMod.finishLocal(scope, 'req-history-r2g2').ok, true);
    assert.doesNotThrow(() => draftMod.save({ ...template, live: [] }));
    const rawDraft = env.drafts.get(DRAFT_KEY);
    const set = global.wx.setStorageSync;
    const get = global.wx.getStorageSync;
    let armed = false;
    global.wx.setStorageSync = (key, value) => {
      if (key !== ARCHIVE_KEY) return set(key, value);
      const parsed = JSON.parse(value);
      const keys = Object.keys(parsed.entries).sort();
      delete parsed.entries[keys.find(name => name !== page.requestId)];
      armed = true;
      return set(key, JSON.stringify(parsed));
    };
    global.wx.getStorageSync = key => {
      if (armed && key === ARCHIVE_KEY) { armed = false; throw new Error('synthetic EIO'); }
      return get(key);
    };
    page.finishFailedDraft();
    env.modals[0].success({ confirm: true });
    global.wx.setStorageSync = set;
    global.wx.getStorageSync = get;
    assert.equal(page.data.draftFinished, false);
    assert.match(page.data.submitError, /不一致或无法回读/);
    const droppedRaw = env.drafts.get(ARCHIVE_KEY);
    assert.ok(runtimeOf(env).guard, '回读未知不得丢掉必要依据');

    page.onUnload();
    resetModules();
    const rebuilt = await openRecordPage(env, ids);
    assert.equal(rebuilt.data.canFinishDraft, false);
    const calls = env.calls.length;
    rebuilt.finishFailedDraft();
    assert.match(rebuilt.data.submitError, /归档核验不一致/);
    assert.equal(env.drafts.get(ARCHIVE_KEY), droppedRaw, '旧表不得被重写');
    assert.equal(env.drafts.get(DRAFT_KEY), rawDraft, '当前草稿不得解除');
    assert.equal(env.calls.length, calls);
    const mod = require('../miniprogram/utils/site-record-draft');
    assert.equal(mod.finishLocal(scope, page.requestId).code, 'DRAFT_ARCHIVE_INTEGRITY_FAILED');
    assert.equal(env.drafts.get(ARCHIVE_KEY), droppedRaw);
  }
});

// ==================== 第29组：R2-h 共享解除槽 / R2-i 只读准入 ====================
// 依据 docs/Codex复核-失败草稿返修a9e8915-20261115.md §2–§3：
// 共享单槽不得被其他作用域覆盖；结束资格检查（含页面加载与弹窗预检）必须只读。
// 第二名「水电」师傅：用于真实的跨账号页面链，不伪造云端角色。
async function addSecondWorker(env, ids) {
  const invitation = await env.call('openid-manager', 'createInvitation',
    { projectId: ids.projectId, role: '师傅', trades: ['防水'] });
  await env.call('openid-worker2', 'applyInvitation', { invitationCode: invitation.invitationCode });
  const worker = await env.call('openid-worker2', 'identify');
  const number = await env.call('openid-worker2', 'requestBindingNumber');
  await env.call('openid-manager', 'approveInvitation', { projectId: ids.projectId,
    invitationId: invitation.invitationId, applicantNumber: number.bindingNumber });
  await env.call('openid-manager', 'createSchedule', {
    projectId: ids.projectId, requestId: 'req-synthetic-schedule-worker2',
    form: { stage: '防水与闭水试验', trade: '防水', workerUserId: worker.userId,
      startDate: TODAY, endDate: '2026-11-06', expectedDate: '2026-11-06',
      restDays: [], content: '闭水试验（worker2）' }
  });
  return worker.userId;
}
async function openRecordPageAs(env, ids, openid) {
  installSiteProof([ids.projectId]);
  env.setOpenid(openid);
  const page = loadPage('record/record.js');
  page.onLoad({ projectId: ids.projectId, mode: 'site' });
  await wait();
  return page;
}

test('R2-h 旧版未确认解除与其他账号、项目、环境的草稿共存', async () => {
  const env = setup(); const ids = await seed(env);
  const { saved } = await releasedPending(env, ids); // A：槽已空 + REMOVING 未确认
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const scopeA = { envId: TARGET_ENV, userId: ids.workerUserId, projectId: ids.projectId };
  const scopeB = { ...scopeA, userId: 'u_synthetic_other_worker' };
  const runtimeBefore = env.drafts.get(RUNTIME_KEY);
  const archiveBefore = env.drafts.get(ARCHIVE_KEY);
  const calls = env.calls.length;
  const base = { ...saved, live: [] };

  for (const [label, scope] of [['账号', scopeB], ['项目', { ...scopeA, projectId: 'p_synthetic_other_project' }],
    ['环境', { ...scopeA, envId: 'cloud1-synthetic-other-env' }]]) {
    assert.equal(draftMod.inspectFinish(scope, saved.requestId).code, 'DRAFT_NOT_FOUND');
    const requestId = 'site-req-synthetic-' + label;
    draftMod.save({ ...base, ...scope, requestId });
    assert.equal(draftMod.read(scope).record.requestId, requestId);
    assert.equal(draftMod.finishLocal(scope, requestId).ok, true);
    assert.equal(env.drafts.get(RUNTIME_KEY), runtimeBefore, label + '：标记原字节不变');
    assert.equal(env.drafts.get(ARCHIVE_KEY), archiveBefore, label + '：原归档不变');
    assert.equal(env.drafts.has(DRAFT_KEY), false, label + '：旧槽维持空');
  }
  assert.equal(env.calls.length, calls, '本机操作零云调用');

  // 另一名师傅从真实页面提交，旧式解除标记保持原状。
  const secondUserId = await addSecondWorker(env, ids);
  assert.notEqual(secondUserId, ids.workerUserId);
  const pageB = await openRecordPageAs(env, ids, 'openid-worker2');
  assert.equal(pageB.data.project.id, ids.projectId);
  assert.equal(pageB.data.canFinishDraft, false, '他人不得看到结束入口');
  pageB.setData({ location: '厨房', note: '虚构测试：他人的新一笔' });
  for (let i = 0; i < 3; i++) { await pageB.capture({ currentTarget: { dataset: { type: 'image' } } }); await wait(5); }
  assert.equal(pageB.data.media.length, 3);
  await pageB.submit();
  await wait(40);
  assert.equal(pageB.completed, true, pageB.data.submitError);
  assert.equal(env.drafts.has(DRAFT_KEY), false, '他人页面使用独立槽');
  assert.equal(env.drafts.get(RUNTIME_KEY), runtimeBefore, '标记仍未被覆盖');

  // 原作用域仍可按原号确认并清理自己的完成标记。
  const done = draftMod.finishLocal(scopeA, saved.requestId);
  assert.equal(done.ok, true, '原作用域可以自己完成核对');
  assert.equal(runtimeOf(env).release.phase, 'RELEASED');
  const freshA = draftMod.save({ ...base, ...scopeA, requestId: 'site-req-synthetic-new-a' });
  assert.equal(freshA.requestId, 'site-req-synthetic-new-a');
  assert.equal(runtimeOf(env).release, null, '本作用域新笔清掉自己的完成标记');
  assert.ok(env.drafts.get(DRAFT_KEY).includes('site-req-synthetic-new-a'));

});

test('R2-i 结束资格检查只读：加载、取消、他人作用域、错项目/环境、错编号零持久写', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  // 造出「依据已落盘、整表写入失败」的窗口：guard 在，旧表保持原样。
  const set = global.wx.setStorageSync;
  global.wx.setStorageSync = (key, value) => {
    if (key === ARCHIVE_KEY) throw new Error('synthetic archive write EIO');
    return set(key, value);
  };
  page.finishFailedDraft();
  env.modals[env.modals.length - 1].success({ confirm: true });
  global.wx.setStorageSync = set;
  assert.equal(page.data.draftFinished, false);
  assert.ok(runtimeOf(env).guard, '核验依据必须留在本机');
  const runtimeBefore = env.drafts.get(RUNTIME_KEY);
  const draftBefore = env.drafts.get(DRAFT_KEY);
  const archiveBefore = env.drafts.get(ARCHIVE_KEY);
  const scopeA = { envId: TARGET_ENV, userId: ids.workerUserId, projectId: ids.projectId };
  const scopeB = { ...scopeA, userId: 'u_synthetic_other_worker' };

  let writes = 0; let removes = 0;
  const remove = global.wx.removeStorageSync;
  global.wx.setStorageSync = (key, value) => { writes += 1; return set(key, value); };
  global.wx.removeStorageSync = key => { removes += 1; return remove(key); };
  let reloaded = null;
  try {
    // 一、纯只读检查：一致形态可用；错号、错项目、错环境、他人账号都只是拒绝。
    assert.equal(draftMod.inspectFinish(scopeA, saved.requestId).ok, true, '一致形态仍可结束');
    assert.equal(draftMod.inspectFinish(scopeA, 'req-synthetic-other-number').code, 'DRAFT_REQUEST_MISMATCH');
    assert.equal(draftMod.inspectFinish({ ...scopeA, projectId: 'p_synthetic_other_project' },
      saved.requestId).code, 'DRAFT_NOT_FOUND');
    assert.equal(draftMod.inspectFinish({ ...scopeA, envId: 'cloud1-synthetic-other-env' },
      saved.requestId).code, 'DRAFT_NOT_FOUND');
    assert.equal(draftMod.inspectFinish(scopeB, saved.requestId).code, 'DRAFT_NOT_FOUND');
    // 二、页面加载（按钮资格）与取消确认同样零写。
    page.onUnload();
    reloaded = await openRecordPage(env, ids);
    assert.equal(reloaded.data.canFinishDraft, true, '一致形态仍显示结束入口');
    const modals = env.modals.length;
    reloaded.finishFailedDraft();
    assert.equal(env.modals.length, modals + 1);
    env.modals[modals].success({ confirm: false });
    assert.equal(reloaded.data.draftFinished, false);
  } finally {
    global.wx.setStorageSync = set;
    global.wx.removeStorageSync = remove;
  }
  assert.equal(writes, 0, '只读检查、页面加载与取消确认零持久写入');
  assert.equal(removes, 0, '不得清理任何键');
  assert.equal(env.drafts.get(RUNTIME_KEY), runtimeBefore, '依据原字节不变');
  assert.equal(env.drafts.get(DRAFT_KEY), draftBefore, '当前草稿原字节不变');
  assert.equal(env.drafts.get(ARCHIVE_KEY), archiveBefore, '旧表原字节不变');

  // 三、用户确认后的同步段里才推进依据核对与清理，并正常收尾。
  const modals = env.modals.length;
  reloaded.finishFailedDraft();
  assert.equal(env.modals.length, modals + 1);
  env.modals[modals].success({ confirm: true });
  assert.equal(reloaded.data.draftFinished, true, '按依据重做核对后完成');
  assert.equal(runtimeOf(env).guard, null, '核验依据已清理');
  assert.equal(env.drafts.has(DRAFT_KEY), false, '槽已解除');
  assert.ok(archiveEntries(env)[saved.requestId], '快照已保留');
  assert.equal(runtimeOf(env).release.phase, 'RELEASED');
});

test('R2-j 旧版已确认标记清理失败时，本作用域仍受限，独立槽可在重建后结束', async () => {
  const env = setup(); const ids = await seed(env);
  const secondUserId = await addSecondWorker(env, ids);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const scopeA = { envId: TARGET_ENV, userId: ids.workerUserId, projectId: ids.projectId };
  const scopeB = { envId: TARGET_ENV, userId: secondUserId, projectId: ids.projectId };

  // 一、A 通过真实页面确认结束：槽已空、标记为 RELEASED 且本实例已确认。
  const { page: pageA, saved: savedA } = await failedBeforePublish(env, ids);
  pageA.finishFailedDraft();
  env.modals[env.modals.length - 1].success({ confirm: true });
  assert.equal(pageA.data.draftFinished, true);
  assert.equal(env.drafts.has(DRAFT_KEY), false);
  assert.equal(runtimeOf(env).release.phase, 'RELEASED');
  assert.equal(runtimeOf(env).release.userId, ids.workerUserId);
  const runtimeDone = env.drafts.get(RUNTIME_KEY);
  const archiveDone = env.drafts.get(ARCHIVE_KEY);
  const calls = env.calls.length;
  const base = { ...savedA, live: [] };

  // 原作用域无法清理时不能开始新笔，另一项目可使用独立槽。
  const set = global.wx.setStorageSync;
  global.wx.setStorageSync = (key, value) => {
    if (key === RUNTIME_KEY && JSON.parse(value).release === null) throw new Error('synthetic clear EIO');
    return set(key, value);
  };
  try {
    assert.equal(draftMod.resolveReleased(scopeA).cleaned, false, '清理失败如实返回');
    assert.equal(env.drafts.get(RUNTIME_KEY), runtimeDone, '清理失败时标记原字节不变');
    assert.throws(() => draftMod.save({ ...base, ...scopeA, requestId: 'req-r2j-self' }),
      error => error && error.code === 'DRAFT_RELEASE_CLEANUP_FAILED');
    const otherProject = { ...scopeA, projectId: 'p_synthetic_other_project' };
    draftMod.save({ ...base, ...otherProject, requestId: 'req-r2j-foreign' });
    assert.equal(draftMod.read(otherProject).record.requestId, 'req-r2j-foreign');
    assert.equal(env.drafts.get(RUNTIME_KEY), runtimeDone);
    assert.equal(env.drafts.get(ARCHIVE_KEY), archiveDone);
    assert.equal(env.calls.length, calls);
  } finally { global.wx.setStorageSync = set; }

  // 原作用域标记仍在，另一账号通过实际页面落入独立槽。
  const pageB = await openRecordPageAs(env, ids, 'openid-worker2');
  await fillAndCapture(pageB, 'image', 3);
  env.db.data.projects[ids.projectId].scheduleWriteMode = 'maintenance';
  await pageB.submit();
  await wait(80);
  env.db.data.projects[ids.projectId].scheduleWriteMode = 'ready';
  const savedB = draftMod.read(scopeB).record;
  assert.equal(savedB.state, 'failed', 'B 形成合法的失败草稿');
  assert.equal(savedB.publishSent, false);
  assert.equal(savedB.userId, secondUserId);
  assert.equal(pageB.data.canFinishDraft, true);

  // 模块重建后 B 仍能确认结束；A 也可自己核对，两个标记互不覆盖。
  resetModules();
  pageB.onUnload();
  const rebuiltB = await openRecordPageAs(env, ids, 'openid-worker2');
  assert.equal(rebuiltB.requestId, pageB.requestId, '恢复绑定原编号');
  assert.equal(rebuiltB.data.canFinishDraft, true, '重建后结束入口仍可用');
  const finishCalls = env.calls.length;
  rebuiltB.finishFailedDraft();
  env.modals[env.modals.length - 1].success({ confirm: true });
  assert.equal(rebuiltB.data.draftFinished, true);
  const rebuiltMod = require('../miniprogram/utils/site-record-draft');
  assert.equal(rebuiltMod.read(scopeB).state, 'none');
  assert.deepEqual(Array.from(env.drafts.values(), raw => JSON.parse(raw))
    .find(value => value.entries?.[pageB.requestId]).entries[pageB.requestId].draft, savedB);
  assert.equal(rebuiltMod.releaseMarker(scopeB).marker.requestId, pageB.requestId);
  assert.equal(env.drafts.get(RUNTIME_KEY), runtimeDone);
  assert.equal(env.drafts.get(ARCHIVE_KEY), archiveDone);
  assert.equal(rebuiltMod.resolveReleased(scopeA).state, 'pending');
  assert.equal(rebuiltMod.finishLocal(scopeA, savedA.requestId).ok, true);
  assert.equal(rebuiltMod.resolveReleased(scopeA).cleaned, true);
  assert.equal(rebuiltMod.resolveReleased(scopeB).cleaned, true);
  assert.equal(env.calls.length, finishCalls, '结束动作零云调用');
});

// ==================== 第31组：结束确认弹窗参数契约（R3-a/b/c） ====================
// 依据 docs/CodeBuddy任务-失败草稿确认文案最小返修-20261115.md §3：
// wx.showModal 的 confirmText/cancelText 最多 4 个字符；旧参数「结束并保留」为 5 字，
// 既有替身只记录参数、不校验长度。这里补可识别旧参数的契约检查与失败零写入回归。
test('确认文案-a 普通结束确认文案为 4 字且满足原生契约，确认后才完成本机结束', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  // 检查器本身必须能识别旧的 5 字参数——不是只比对当前常量。
  assert.match(modalTextError({ confirmText: '结束并保留', cancelText: '取消' }), /confirmText/);
  assert.match(modalTextError({ confirmText: '结束保留', cancelText: '取消取消取' }), /cancelText/);
  assert.equal(modalTextError({ confirmText: '结束保留', cancelText: '取消' }), '');

  const draftRaw = env.drafts.get(DRAFT_KEY);
  const calls = env.calls.length;
  page.finishFailedDraft();
  assert.equal(env.modals.length, 1);
  const modal = env.modals[0];
  assert.equal(modal.title, '结束本机失败草稿');
  assert.equal(modal.confirmText, '结束保留', '普通结束分支必须为 4 字');
  assert.equal(modal.cancelText, '取消');
  assert.equal(modal.confirmText.length, 4);
  assert.equal(env.modalViolations.length, 0, '不得向原生弹窗传超限文案');
  assert.equal(env.drafts.get(DRAFT_KEY), draftRaw, '确认前零持久写');
  assert.equal(archiveRaw(env), '', '确认前不写归档');

  modal.success({ confirm: true });
  assert.equal(page.data.draftFinished, true);
  assert.equal(page.finishing, false, '忙标志已释放');
  assert.equal(env.drafts.has(DRAFT_KEY), false, '槽已解除');
  assert.ok(archiveEntries(env)[saved.requestId], '快照已保留');
  assert.equal(runtimeOf(env).release.phase, 'RELEASED');
  assert.equal(env.calls.length, calls, '结束动作零云调用');
});

test('确认文案-b 恢复核对弹窗仍为 4 字：取消不清理，确认后才完成', async () => {
  const env = setup(); const ids = await seed(env);
  const { saved } = await releasedPending(env, ids);
  const page = await openRecordPage(env, ids);
  assert.equal(page.data.canFinishDraft, true);
  const runtimeBefore = env.drafts.get(RUNTIME_KEY);
  const calls = env.calls.length;
  page.finishFailedDraft();
  const modal = env.modals.at(-1);
  assert.equal(modal.title, '完成上次未确认的结束');
  assert.equal(modal.confirmText, '完成核对', '恢复分支文案保持 4 字');
  assert.equal(modal.cancelText, '取消');
  assert.equal(env.modalViolations.length, 0);

  modal.success({ confirm: false });
  assert.equal(env.drafts.get(RUNTIME_KEY), runtimeBefore, '取消不清理解除标记');
  assert.equal(page.data.draftFinished, false);
  assert.equal(page.finishing, false);
  assert.equal(env.calls.length, calls);

  page.finishFailedDraft();
  env.modals.at(-1).success({ confirm: true });
  assert.equal(page.data.draftFinished, true, '确认后按原快照完成核对');
  assert.equal(runtimeOf(env).release.phase, 'RELEASED');
  assert.ok(archiveEntries(env)[saved.requestId]);
  assert.equal(env.calls.length, calls, '核对动作零云调用');
});

test('确认文案-c 弹窗取消、fail 回调与同步抛错：零持久写、零请求、不解除、不报完成', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  const draftRaw = env.drafts.get(DRAFT_KEY);
  const calls = env.calls.length;
  const untouched = label => {
    assert.equal(env.drafts.get(DRAFT_KEY), draftRaw, label + '：草稿原字节不变');
    assert.equal(archiveRaw(env), '', label + '：不得写归档');
    assert.equal(runtimeOf(env), null, label + '：不得写运行期事实');
    assert.equal(env.calls.length, calls, label + '：零业务请求');
    assert.equal(page.data.draftFinished, false, label + '：不得报告完成');
    assert.equal(page.finishing, false, label + '：忙标志已释放');
  };

  // 一、用户取消。
  page.finishFailedDraft();
  env.modals.at(-1).success({ confirm: false });
  untouched('取消');

  // 二、原生 fail 回调：显示原固定错误，不写任何键。
  page.finishFailedDraft();
  env.modals.at(-1).fail({ errMsg: 'showModal:fail' });
  assert.match(page.data.submitError, /确认窗口未能打开/);
  untouched('fail 回调');

  // 三、同步抛错：同样只收忙标志并提示，不写任何键。
  const showModal = global.wx.showModal;
  const before = env.modals.length;
  global.wx.showModal = () => { throw new Error('synthetic modal throw'); };
  page.finishFailedDraft();
  global.wx.showModal = showModal;
  assert.equal(env.modals.length, before, '抛错时没有可记录的弹窗参数');
  assert.match(page.data.submitError, /确认窗口未能打开/);
  untouched('同步抛错');

  // 四、忙标志释放后仍能正常结束，且全程没有超限文案。
  assert.equal(env.modalViolations.length, 0);
  const beforeOk = env.modals.length;
  page.finishFailedDraft();
  assert.equal(env.modals.length, beforeOk + 1);
  env.modals.at(-1).success({ confirm: true });
  assert.equal(page.data.draftFinished, true);
  assert.ok(archiveEntries(env)[saved.requestId]);
  assert.equal(env.modalViolations.length, 0);
});

// ==================== 第32组：草稿恢复时区分「确认缺失」与「暂时查不到」 ====================
// 依据 docs/CodeBuddy任务-现场草稿影像路径暂不可核实-20261119.md §「一次本地修复及验收」：
// 只有确认临时文件不存在才提示补拍；接口不可用 / 读取异常一律按「暂时无法核对」，
// 保留原编号、位置说明与影像条目，且不当作可提交（不上传、不发布、不换号）。
function unreadableFs(message) {
  return () => ({ accessSync: () => {
    const error = new Error(message);
    error.errMsg = message;
    throw error;
  } });
}

test('检查项-a 临时文件四态：可读取、确认缺失、接口不可用、读取异常分别归类', async () => {
  setup();
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const record = { media: [{ id: 'm1', path: 'p1' }, { id: 'm2', path: 'p2' }, { id: 'm3', path: 'p3' }] };
  const manager = global.wx.getFileSystemManager;
  try {
    // 一、混合：可读 + 确认缺失 + 读取异常。
    global.wx.getFileSystemManager = () => ({ accessSync: p => {
      if (p === 'p1') return;
      if (p === 'p2') throw missingFileError();
      throw Object.assign(new Error('accessSync:fail permission denied'),
        { errMsg: 'accessSync:fail permission denied' });
    } });
    const mixed = draftMod.checkPaths(record);
    assert.deepEqual(mixed.usable, ['m1'], '可读取单独归类');
    assert.deepEqual(mixed.stale, ['m2'], '只有确认不存在才算失效');
    assert.deepEqual(mixed.unverified, ['m3'], '读取异常按暂时无法核对');
    assert.equal(mixed.verifiable, true);
    // 二、检查接口不可用：全部暂时无法核对，不得当成失效。
    global.wx.getFileSystemManager = undefined;
    const noApi = draftMod.checkPaths(record);
    assert.deepEqual(noApi.stale, [], '不得把查不到当成已失效');
    assert.deepEqual(noApi.unverified, ['m1', 'm2', 'm3']);
    assert.equal(noApi.verifiable, false);
    // 三、取接口就抛：同样按暂时无法核对。
    global.wx.getFileSystemManager = () => { throw new Error('synthetic api error'); };
    assert.deepEqual(draftMod.checkPaths(record).unverified, ['m1', 'm2', 'm3']);
    // 四、没有 accessSync 方法：按暂时无法核对。
    global.wx.getFileSystemManager = () => ({});
    const noMethod = draftMod.checkPaths(record);
    assert.deepEqual(noMethod.unverified, ['m1', 'm2', 'm3']);
    assert.equal(noMethod.verifiable, false);
  } finally { global.wx.getFileSystemManager = manager; }
});

test('检查项-b 暂时查不到：保留条目并阻止上传，文件恢复可读后按原稿同编号继续', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  assert.equal(saved.state, 'failed');
  assert.equal(saved.media.length, 3);
  assert.equal(saved.uploads.length, 0, '失败草稿没有上传意图');
  const requestId = saved.requestId;
  page.onUnload();

  const manager = global.wx.getFileSystemManager;
  global.wx.getFileSystemManager = unreadableFs('accessSync:fail permission denied');
  const blocked = await openRecordPage(env, ids);
  assert.equal(blocked.requestId, requestId, '仍绑定原编号');
  assert.equal(blocked.data.media.length, 3, '暂时查不到必须保留全部影像条目');
  assert.equal(blocked.data.images.length, 3);
  assert.equal(blocked.data.location, saved.location, '位置说明保持');
  assert.equal(blocked.data.note, saved.note);
  assert.equal(blocked.data.mediaUnverified, true);
  assert.match(blocked.data.draftNotice, /暂时无法核对/);
  assert.equal(/已失效/.test(blocked.data.draftNotice), false, '不得误报临时文件已失效');
  assert.match(blocked.data.mediaHint, /暂时无法核对/);

  const calls = env.calls.length;
  const draftRaw = env.drafts.get(DRAFT_KEY);
  const uploadsBefore = env.storage.uploadCalls.length;
  await blocked.submit();
  await wait(40);
  assert.equal(env.calls.length, calls, '暂不可核实不得触发任何业务请求');
  assert.equal(env.storage.uploadCalls.length, uploadsBefore, '不得上传');
  assert.equal(env.drafts.get(DRAFT_KEY), draftRaw, '不得改写草稿');
  assert.match(blocked.data.submitError, /暂时无法核对/);
  assert.equal(blocked.completed, false);

  // 文件恢复可读：重新进入即按原稿继续，同编号上传并发布。
  global.wx.getFileSystemManager = manager;
  blocked.onUnload();
  const resumed = await openRecordPage(env, ids);
  assert.equal(resumed.requestId, requestId, '不换号');
  assert.equal(resumed.data.media.length, 3);
  assert.equal(resumed.data.mediaUnverified, false);
  assert.equal(/暂时无法核对/.test(resumed.data.draftNotice), false);
  await resumed.submit();
  await wait(160);
  assert.equal(resumed.completed, true, '恢复可读后可按原稿继续');
  assert.equal(env.storage.uploadCalls.length - uploadsBefore, 3, '只上传这三张，不误传');
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).requestId, requestId, '原编号不变');
  assert.equal(Object.values(env.db.data.site_records).length, 1);

  // 对照：确认不存在仍走原补拍路径（移除条目并提示补拍，且不算「暂时无法核对」）。
  const env2 = setup(); const ids2 = await seed(env2);
  const { page: page2 } = await failedBeforePublish(env2, ids2);
  page2.onUnload();
  global.wx.getFileSystemManager = () => ({ accessSync: () => { throw missingFileError(); } });
  const dropped = await openRecordPage(env2, ids2);
  global.wx.getFileSystemManager = manager;
  assert.equal(dropped.data.media.length, 0, '确认缺失才移除条目');
  // 断言迁移：缺项提示改为如实给出原有/缺失/当前数量（原「已失效，请补拍」不再使用）。
  assert.match(dropped.data.draftNotice, /原有 3 张，其中 3 张影像的临时文件已失效、未纳入/);
  assert.match(dropped.data.draftNotice, /当前 0 张/);
  assert.equal(dropped.data.mediaUnverified, false, '确认缺失不归入暂时无法核对');
});

test('检查项-c 未决上传：文件查不到也不重传、不改号，仍按原编号核对', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  page.onUnload();
  // 合成「三张都已占用发送、结果未知」的上传行（发送后进程中断的形态）：
  // 这种条目复核不依赖本机文件，也不得重传、换号或解锁。
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const rows = saved.media.map((item, index) => ({ mediaId: item.id,
    uploadId: `mu_synthetic_sending_${index}`, cloudPath: `temp/site-records/synthetic/sending-${index}.jpg`,
    fileID: '', declared: item.declared, status: 'sending' }));
  assert.doesNotThrow(() => draftMod.save({ ...saved, uploads: rows, live: [] }));
  const manager = global.wx.getFileSystemManager;
  global.wx.getFileSystemManager = unreadableFs('accessSync:fail EIO');
  const reopened = await openRecordPage(env, ids);
  global.wx.getFileSystemManager = manager;
  assert.equal(reopened.data.media.length, 3, '影像条目保留');
  assert.equal(reopened.data.uploads.length, 3);
  assert.equal(reopened.data.mediaUnverified, false, '已进入发送的条目不因查不到而阻塞核对');
  assert.match(reopened.data.draftNotice, /结果未知|原编号核对/);
  const calls = env.calls.length;
  const uploadsBefore = env.storage.uploadCalls.length;
  await reopened.submit();
  await wait(40);
  const newActions = [...new Set(env.calls.slice(calls).map(row => row.data.action))];
  assert.deepEqual(newActions, ['getSiteMediaUploadResult'],
    '只走只读结果核对，不发起 prepare / confirm / publish');
  assert.equal(env.storage.uploadCalls.length, uploadsBefore, '不重传');
  assert.match(reopened.data.submitError, /仍然未知|原编号核对/);
  const after = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(after.requestId, saved.requestId, '不换号');
  assert.deepEqual(after.uploads.map(item => item.status), ['sending', 'sending', 'sending'],
    '不因核对而解锁已占用发送');
  assert.deepEqual(after.uploads.map(item => item.uploadId), rows.map(item => item.uploadId),
    '原上传编号不变');
});

test('检查项-d 发布已冻结：文件查不到不解除冻结、不重发，仍用原编号完成核对', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  env.dropPublishOnce();
  await page.submit();
  await wait(90);
  const frozen = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(frozen.state, 'unknown');
  assert.equal(frozen.publishSent, true);
  assert.equal(page.data.unknownResult, true);
  const requestId = frozen.requestId;
  const uploadsAfterPublish = env.storage.uploadCalls.length;
  page.onUnload();

  // 临时文件全部查不到：已确认的影像不再需要本机文件，续作仍走原编号核对。
  const manager = global.wx.getFileSystemManager;
  global.wx.getFileSystemManager = unreadableFs('accessSync:fail EIO');
  const reopened = await openRecordPage(env, ids);
  assert.equal(reopened.requestId, requestId);
  assert.equal(reopened.data.media.length, 3);
  assert.equal(reopened.data.mediaUnverified, false, '已确认上传的影像不因查不到而阻塞');
  assert.match(reopened.data.draftNotice, /结果未知/);
  assert.equal(/暂时无法核对/.test(reopened.data.draftNotice), false);
  assert.equal(reopened.data.unknownResult, true);
  await reopened.submit();
  await wait(140);
  global.wx.getFileSystemManager = manager;
  assert.equal(reopened.completed, true, '按原负载核对完成');
  assert.equal(env.storage.uploadCalls.length, uploadsAfterPublish, '不重新上传');
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).requestId, requestId, '不换号');
  assert.equal(Object.values(env.db.data.site_records).length, 1, '不重复发布');
});

// ==================== 第33组：prepared 缺失、缺失判定收紧、同页编辑后状态同步 ====================
// 依据 docs/Codex集中复核-现场草稿影像三态-2ec2aed-20261119.md 三项反例：
// 1) prepared（已取得上传编号、尚未发送）仍依赖本机文件，确认缺失必须补拍、不得占用发送；
// 2) 权限/I/O 错误即使路径含 enoent 也不判缺失，冲突信号保留待核对；
// 3) 同页移除/补拍后按当前影像与上传阶段更新提示与提交条件。
test('检查项-e prepared 但仍需本机文件且确认缺失：提示补拍、不占用发送，补拍后同编号继续', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 3);
  // 前两张正常确认，第三张在确认阶段被拒：留下真实上传/确认事实与一条 uploaded 行。
  const detect = env.boundaries.detect.bind(env.boundaries);
  let confirms = 0;
  env.boundaries.detect = async args => {
    confirms += 1;
    if (confirms === 3) return { verdict: 'fail', cleanup: 'CONFIRMED' };
    return detect(args);
  };
  await page.submit();
  await wait(160);
  const failed = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(failed.state, 'failed');
  assert.deepEqual(failed.uploads.map(row => row.status), ['confirmed', 'confirmed', 'uploaded'],
    '失败草稿停在「两张已确认、一张已上传待确认」');
  const retaken = failed.media[2];
  // 还原「已取得上传编号、确证尚未发送」的阶段，并让该条目的临时文件明确不存在。
  env.drafts.set(DRAFT_KEY, JSON.stringify({ ...failed, uploads: failed.uploads.map(row =>
    row.mediaId === retaken.id ? { ...row, status: 'prepared', fileID: '' } : row) }));
  env.fileIndex.delete(retaken.path);
  page.onUnload();

  const reopened = await openRecordPage(env, ids);
  assert.equal(reopened.requestId, failed.requestId, '原提交编号保留');
  assert.equal(reopened.data.media.length, 2, '确认缺失且仍需本机文件的条目移出列表');
  assert.equal(reopened.data.uploads.length, 2, 'prepared 空壳不保留，也不占用为可能已发送');
  assert.deepEqual(reopened.data.uploads.map(row => row.status), ['confirmed', 'confirmed']);
  assert.deepEqual(reopened.data.uploads.map(row => row.uploadId),
    failed.uploads.slice(0, 2).map(row => row.uploadId), '其他影像已有的上传事实原样保留');
  assert.match(reopened.data.draftNotice, /原有 3 张，其中 1 张影像的临时文件已失效、未纳入/);
  assert.match(reopened.data.draftNotice, /当前 2 张/);
  assert.match(reopened.data.mediaHint, /至少拍摄 3 张照片/);
  assert.equal(reopened.data.mediaUnverified, false, '确认缺失走补拍，不属于暂时无法核对');
  const calls = env.calls.length;
  const uploadsBefore = env.storage.uploadCalls.length;
  await reopened.submit();
  await wait(40);
  assert.equal(env.calls.length, calls, '数量不足时零业务请求');
  assert.equal(env.storage.uploadCalls.length, uploadsBefore, '不得向失效路径发起上传');

  // 补拍一张：按原编号继续，只为新的一张发送。
  await reopened.capture({ currentTarget: { dataset: { type: 'image' } } });
  await wait(5);
  assert.equal(reopened.data.media.length, 3);
  assert.match(reopened.data.mediaHint, /可以发布/);
  await reopened.submit();
  await wait(220);
  assert.equal(reopened.completed, true, JSON.stringify(reopened.data.submitError));
  assert.equal(env.storage.uploadCalls.length - uploadsBefore, 1, '只为补拍的那张上传');
  const preparedIds = env.calls.filter(row => row.data.action === 'prepareSiteMediaUpload')
    .map(row => row.data.requestId);
  assert.deepEqual([...new Set(preparedIds)], [failed.requestId], '全部按原编号准备');
  const published = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(published.state, 'published');
  assert.equal(published.requestId, failed.requestId);
  assert.equal(Object.values(env.db.data.site_records).length, 1);
});

test('检查项-f 权限/I/O 错误即使路径含 enoent 也不判缺失；明确 ENOENT 仍提示补拍', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const target = saved.media[0].path;
  const manager = global.wx.getFileSystemManager;
  // 结构化 code 为 EACCES、消息里出现「permission denied」并带一个文件名含 enoent 的路径。
  global.wx.getFileSystemManager = () => ({
    accessSync: filePath => {
      if (filePath !== target) return;
      const error = new Error('accessSync:fail permission denied, open \'/sdcard/enoent.jpg\'');
      error.errMsg = error.message;
      error.code = 'EACCES';
      throw error;
    }
  });
  page.onUnload();
  const blocked = await openRecordPage(env, ids);
  assert.equal(blocked.data.media.length, 3, '权限错误不得删条目');
  assert.equal(blocked.data.location, saved.location, '位置说明保留');
  assert.equal(blocked.data.note, saved.note, '现场说明保留');
  assert.equal(/已失效/.test(blocked.data.draftNotice), false, '不得误报临时文件已失效');
  assert.match(blocked.data.draftNotice, /暂时无法核对/);
  assert.match(blocked.data.mediaHint, /暂时无法核对/);
  assert.equal(blocked.data.mediaUnverified, true);
  const calls = env.calls.length;
  const uploadsBefore = env.storage.uploadCalls.length;
  await blocked.submit();
  await wait(40);
  assert.equal(env.calls.length, calls, '零业务请求');
  assert.equal(env.storage.uploadCalls.length, uploadsBefore, '不得上传');

  // 同一路径改为明确的 ENOENT：才提示补拍。
  global.wx.getFileSystemManager = () => ({
    accessSync: filePath => {
      if (filePath !== target) return;
      const error = new Error('accessSync:fail no such file or directory, open \'' + target + '\'');
      error.errMsg = error.message;
      error.code = 'ENOENT';
      throw error;
    }
  });
  blocked.onUnload();
  const missing = await openRecordPage(env, ids);
  global.wx.getFileSystemManager = manager;
  assert.equal(missing.data.media.length, 2, '明确不存在才移出条目');
  assert.match(missing.data.draftNotice, /其中 1 张影像的临时文件已失效、未纳入/);
  assert.match(missing.data.draftNotice, /当前 2 张/);
  assert.equal(missing.data.mediaUnverified, false);

  // 信号冲突（既有缺失字样又有权限字样）或原因含糊：保留待核对，不当作已失效。
  const record = { media: [{ id: 'x1', path: 'p1' }, { id: 'x2', path: 'p2' }] };
  global.wx.getFileSystemManager = () => ({
    accessSync: filePath => {
      const error = new Error(filePath === 'p1'
        ? 'accessSync:fail no such file or directory (permission denied)'
        : 'accessSync:fail unknown reason');
      error.errMsg = error.message;
      throw error;
    }
  });
  const mixed = draftMod.checkPaths(record);
  global.wx.getFileSystemManager = manager;
  assert.deepEqual(mixed.stale, [], '冲突或含糊信号不得判为缺失');
  assert.deepEqual(mixed.unverified, ['x1', 'x2']);
});

test('检查项-g 同页移除/补拍后按当前影像与上传阶段更新提示与提交条件', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids, 4);
  const target = saved.media[3].path;
  const manager = global.wx.getFileSystemManager;
  global.wx.getFileSystemManager = () => ({
    accessSync: filePath => {
      if (filePath !== target) return;
      const error = new Error('accessSync:fail permission denied');
      error.errMsg = error.message;
      error.code = 'EACCES';
      throw error;
    }
  });
  page.onUnload();
  const opened = await openRecordPage(env, ids);
  global.wx.getFileSystemManager = manager;
  assert.equal(opened.data.media.length, 4);
  assert.equal(opened.data.mediaUnverified, true);
  assert.match(opened.data.mediaHint, /暂时无法核对/);
  const calls = env.calls.length;
  const uploadsBefore = env.storage.uploadCalls.length;

  // 一、移除无关的可读项：不得解除保护，仍零误发送。
  const unrelated = opened.data.media[0].id;
  opened.removeMedia({ currentTarget: { dataset: { id: unrelated } } });
  assert.equal(opened.data.media.length, 3);
  assert.equal(opened.data.mediaUnverified, true, '移除无关项不得解除保护');
  assert.match(opened.data.mediaHint, /暂时无法核对/);
  await opened.submit();
  await wait(40);
  assert.equal(env.calls.length, calls, '仍有待核对项时零业务请求');
  assert.equal(env.storage.uploadCalls.length, uploadsBefore, '仍有待核对项时零上传');
  assert.match(opened.data.submitError, /暂时无法核对/);

  // 二、移除唯一的待核对项：保护解除，但数量不足仍不能发布。
  opened.removeMedia({ currentTarget: { dataset: { id: saved.media[3].id } } });
  assert.equal(opened.data.media.length, 2);
  assert.equal(opened.data.mediaUnverified, false, '移除唯一待核对项后保护解除');
  assert.match(opened.data.mediaHint, /至少拍摄 3 张照片/);
  await opened.submit();
  await wait(20);
  assert.equal(env.calls.length, calls, '数量不足仍零请求');

  // 三、补拍一张可读影像：三张齐备，按原编号发布。
  await opened.capture({ currentTarget: { dataset: { type: 'image' } } });
  await wait(5);
  assert.equal(opened.data.media.length, 3);
  assert.equal(opened.data.mediaUnverified, false);
  assert.match(opened.data.mediaHint, /可以发布/);
  await opened.submit();
  await wait(220);
  assert.equal(opened.completed, true, JSON.stringify(opened.data.submitError));
  assert.equal(env.storage.uploadCalls.length - uploadsBefore, 3, '三张各上传一次，无重复');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).requestId, saved.requestId, '原编号不变');
});

// ==================== 第34组：未决上传的核对入口、缺失判定收紧、提示同步 ====================
// 依据 docs/Codex集中复核-草稿三态返修562c2f8-20261119.md 三项：
// 1) sending/upload_unknown 条目不得移除，缺项未决行的草稿不继续准备上传；
// 2) 带空格路径 / 冲突字段 / I/O 字样都不得判为缺失，常规 ENOENT 仍提示补拍；
// 3) 同页移除、补拍后媒体提示、草稿提示与实际提交行为一致，需重进时明确告知。
function pendingRowFor(item, index, status) {
  // sending/upload_unknown 只允许空 fileID 占位（与产品阶段约束一致）。
  return { ...uploadRowFor(item, index, 'prepared'), status };
}
function actionCountOf(env, action) {
  return env.calls.filter(row => row.data.action === action).length;
}

test('检查项-h sending/upload_unknown 条目不得移除：保留影像与原意图，提交只走原号核对', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids, 4);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  assert.equal(draftMod.finish(saved.requestId, { state: 'failed',
    uploads: [pendingRowFor(saved.media[0], 0, 'sending'),
      pendingRowFor(saved.media[1], 1, 'upload_unknown')] }), true);
  page.onUnload();
  const opened = await openRecordPage(env, ids);
  assert.equal(opened.data.media.length, 4);
  assert.equal(opened.data.uploads.length, 2);
  assert.match(opened.data.draftNotice, /结果未知/);

  const diskBefore = env.drafts.get(DRAFT_KEY);
  const calls = env.calls.length;
  const uploadsBefore = env.storage.uploadCalls.length;
  for (const [label, item] of [['sending', saved.media[0]], ['upload_unknown', saved.media[1]]]) {
    opened.removeMedia({ currentTarget: { dataset: { id: item.id } } });
    assert.equal(opened.data.media.length, 4, label + '：影像必须保留');
    assert.equal(opened.data.uploads.length, 2, label + '：原上传意图必须保留');
    assert.match(opened.data.submitError, /原编号核对/, label + '：须说明按原号核对');
  }
  assert.equal(env.drafts.get(DRAFT_KEY), diskBefore, '拒绝移除不得写盘');
  assert.equal(env.calls.length, calls, '拒绝移除不得发请求');

  // 有云端事实以外、无行的条目仍可正常编辑。
  opened.removeMedia({ currentTarget: { dataset: { id: saved.media[2].id } } });
  assert.equal(opened.data.media.length, 3, '其他条目仍可移除');
  assert.equal(opened.data.uploads.length, 2, '移除无行条目不改变未决意图');

  // 提交：不准备新上传、不上传、不确认，只按原编号只读核对。
  const prepareBefore = actionCountOf(env, 'prepareSiteMediaUpload');
  const confirmBefore = actionCountOf(env, 'confirmSiteMediaUpload');
  await opened.submit();
  await wait(60);
  assert.equal(actionCountOf(env, 'prepareSiteMediaUpload'), prepareBefore, '不得准备新上传');
  assert.equal(env.storage.uploadCalls.length, uploadsBefore, '不得上传');
  assert.equal(actionCountOf(env, 'confirmSiteMediaUpload'), confirmBefore, '不得确认');
  assert.match(opened.data.submitError, /原编号核对|仍未知/);
  assert.equal(Object.values(env.db.data.site_records || {}).length, 0);

  // 重进页面：加载只发上下文与列表两次只读请求，未决意图仍在。
  const beforeLoad = env.calls.length;
  opened.onUnload();
  const again = await openRecordPage(env, ids);
  await wait(20);
  const loaded = env.calls.slice(beforeLoad).map(row => row.data.action);
  assert.deepEqual(loaded, ['getSiteRecordContext'], '重进只做原有的一次上下文读取');
  assert.equal(again.data.media.length, 3, '重进按磁盘事实恢复（页面编辑不当作已保存）');
  assert.equal(again.data.uploads.length, 2, '未决上传意图仍在，可用于原号核对');
  assert.match(again.data.draftNotice, /结果未知/);
});

test('检查项-i 缺项未决行：保留原始事实、提示异常并阻止继续准备上传', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids, 4);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  assert.equal(draftMod.finish(saved.requestId, { state: 'failed',
    uploads: [pendingRowFor(saved.media[3], 3, 'sending')] }), true);
  // 构造「已保存的草稿缺少影像条目、未决上传行仍在」。
  const disk = JSON.parse(env.drafts.get(DRAFT_KEY));
  env.drafts.set(DRAFT_KEY, JSON.stringify({ ...disk,
    media: disk.media.filter(item => item.id !== saved.media[3].id) }));
  page.onUnload();

  const broken = env.drafts.get(DRAFT_KEY);
  const opened = await openRecordPage(env, ids);
  assert.equal(opened.data.media.length, 3);
  assert.equal(opened.data.uploadAnomaly, true, '缺项未决行必须被识别');
  assert.equal(opened.data.uploads.length, 1, '原始上传行必须保留，不静默隐藏');
  assert.equal(opened.data.uploads[0].mediaId, saved.media[3].id);
  // 断言迁移：异常态改为「本页已暂停 + 保留事实」，不再给本页无法执行的核对指引。
  assert.match(opened.data.draftNotice, /本页已暂停/);
  assert.match(opened.data.draftNotice, /缺少影像条目但仍有未决上传/);
  assert.equal(/原编号核对/.test(opened.data.draftNotice), false, '本页无核对操作，不得给出该指引');
  assert.match(opened.data.mediaHint, /本页已暂停/);

  const calls = env.calls.length;
  const uploadsBefore = env.storage.uploadCalls.length;
  const prepareBefore = actionCountOf(env, 'prepareSiteMediaUpload');
  await opened.submit();
  await wait(40);
  assert.equal(env.calls.length, calls, '异常态不得发起任何请求');
  assert.equal(actionCountOf(env, 'prepareSiteMediaUpload'), prepareBefore);
  assert.equal(env.storage.uploadCalls.length, uploadsBefore);
  assert.match(opened.data.submitError, /未决上传/);
  assert.equal(env.drafts.get(DRAFT_KEY), broken, '原始事实不得被改写或清理');

  // 重进：状态与磁盘事实一致，加载只有两次只读请求。
  const beforeLoad = env.calls.length;
  opened.onUnload();
  const again = await openRecordPage(env, ids);
  await wait(20);
  const loaded = env.calls.slice(beforeLoad).map(row => row.data.action);
  assert.deepEqual(loaded, ['getSiteRecordContext'], '重进只做原有的一次上下文读取');
  assert.equal(again.data.uploadAnomaly, true);
  assert.equal(again.data.uploads.length, 1);
  assert.equal(again.data.media.length, 3);
  assert.equal(env.drafts.get(DRAFT_KEY), broken, '重进不得改写');
});

test('检查项-j 带空格路径、I/O 字样与冲突字段都不判缺失；常规 ENOENT 仍提示补拍', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids, 4);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const manager = global.wx.getFileSystemManager;
  const target = saved.media[0].path;
  // 无 code 的模拟 I/O 错误，路径含空格且文件名带 enoent。
  global.wx.getFileSystemManager = () => ({
    accessSync: filePath => {
      if (filePath !== target) return;
      const error = new Error('accessSync:fail I/O error, open "/tmp/site photo enoent.jpg"');
      error.errMsg = error.message;
      throw error;
    }
  });
  page.onUnload();
  const opened = await openRecordPage(env, ids);
  assert.equal(opened.data.media.length, 4, '带空格路径的错误不得隐藏照片');
  assert.equal(/已失效/.test(opened.data.draftNotice), false);
  assert.equal(/已失效/.test(opened.data.mediaHint), false);
  assert.equal(opened.data.mediaUnverified, true, '保留并等待重新核对');
  assert.match(opened.data.mediaHint, /重新进入本页/);
  const calls = env.calls.length;
  await opened.submit();
  await wait(40);
  assert.equal(env.calls.length, calls, '待核对时零请求');

  // 原因冲突与字段矛盾：一律保留待核对。
  const record = { media: [{ id: 'a', path: 'pa' }, { id: 'b', path: 'pb' }, { id: 'c', path: 'pc' }] };
  const cases = [
    ['缺失与 I/O 冲突', () => Object.assign(new Error('no such file or directory; input/output error'),
      { errMsg: 'accessSync:fail no such file or directory; input/output error' })],
    ['code=ENOENT 但文字权限拒绝', () => Object.assign(
      new Error('accessSync:fail permission denied, open "/tmp/x.jpg"'),
      { errMsg: 'accessSync:fail permission denied, open "/tmp/x.jpg"', code: 'ENOENT' })],
    ['文件名含缺失短语', () => Object.assign(new Error('accessSync:fail I/O error, open "/tmp/no such file.jpg"'),
      { errMsg: 'accessSync:fail I/O error, open "/tmp/no such file.jpg"' })]
  ];
  for (const [label, make] of cases) {
    global.wx.getFileSystemManager = () => ({ accessSync: () => { throw make(); } });
    const out = draftMod.checkPaths(record);
    global.wx.getFileSystemManager = manager;
    assert.deepEqual(out.stale, [], label + '：不得判为缺失');
    assert.deepEqual(out.unverified, ['a', 'b', 'c'], label);
  }

  // 常规 ENOENT 对照：结构 code 与平台原句都仍判缺失并提示补拍。
  global.wx.getFileSystemManager = () => ({
    accessSync: () => { throw Object.assign(new Error('accessSync:fail no such file or directory'),
      { errMsg: 'accessSync:fail no such file or directory', code: 'ENOENT' }); }
  });
  assert.deepEqual(draftMod.checkPaths(record).stale, ['a', 'b', 'c'], '明确 ENOENT 仍补拍');
  global.wx.getFileSystemManager = () => ({
    accessSync: () => { const error = new Error('accessSync:fail no such file or directory');
      error.errMsg = error.message; throw error; }
  });
  assert.deepEqual(draftMod.checkPaths(record).stale, ['a', 'b', 'c'], '无 code 的平台原句仍补拍');
  global.wx.getFileSystemManager = manager;
});

test('检查项-k 同页移除/补拍后媒体提示与草稿提示一致，重进核对写清楚', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids, 4);
  const target = saved.media[3].path;
  const manager = global.wx.getFileSystemManager;
  global.wx.getFileSystemManager = () => ({
    accessSync: filePath => {
      if (filePath !== target) return;
      const error = new Error('accessSync:fail permission denied');
      error.errMsg = error.message;
      error.code = 'EACCES';
      throw error;
    }
  });
  page.onUnload();
  const opened = await openRecordPage(env, ids);
  global.wx.getFileSystemManager = manager;
  assert.equal(opened.data.media.length, 4);
  assert.match(opened.data.mediaHint, /暂时无法核对/);
  assert.match(opened.data.mediaHint, /重新进入本页/);
  assert.match(opened.data.draftNotice, /暂时无法核对/);
  assert.match(opened.data.draftNotice, /重新进入本页/);

  // 提交提示也必须说明「重进会重新核对」，不能只让用户盲试。
  await opened.submit();
  await wait(20);
  assert.match(opened.data.submitError, /重新进入本页/);

  // 移除该待核对项：两处提示同时改为可发布，不再残留「暂时无法核对」。
  opened.removeMedia({ currentTarget: { dataset: { id: saved.media[3].id } } });
  assert.equal(opened.data.media.length, 3);
  assert.equal(opened.data.mediaUnverified, false);
  assert.match(opened.data.mediaHint, /可以发布/);
  assert.equal(/暂时无法核对/.test(opened.data.draftNotice), false, '草稿提示必须同步失效');
  assert.equal(/暂不能提交/.test(opened.data.draftNotice), false);
  const calls = env.calls.length;
  const uploadsBefore = env.storage.uploadCalls.length;
  await opened.submit();
  await wait(200);
  assert.equal(opened.completed, true, JSON.stringify(opened.data.submitError));
  assert.equal(env.storage.uploadCalls.length - uploadsBefore, 3, '三张各上传一次');
  assert.equal(Object.values(env.db.data.site_records).length, 1);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).requestId, saved.requestId);
  assert.equal(env.calls.length > calls, true, '提交确实发出了请求（未被旧结论拦住）');
});

// ==================== 第35组：缺失判定、缺项提示、已上传移除、缺项未决统一 ====================
// 依据 docs/Codex集中复核-草稿三态二轮73f4835-20261119.md 四项：按「四张照片从恢复到最终发布」验收。
test('检查项-l 同一通用错误只换文件名不得改变分类；明确 ENOENT 仍判缺失', async () => {
  const env = setup(); const ids = await seed(env);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const manager = global.wx.getFileSystemManager;
  const record = { media: [{ id: 'a', path: 'pa' }, { id: 'b', path: 'pb' }] };
  // 同一无 code 的通用错误，只把路径换成含「file not found」的文件名。
  for (const target of ['/tmp/plain.jpg', '/tmp/file not found.jpg']) {
    global.wx.getFileSystemManager = () => ({
      accessSync: () => {
        const error = new Error('accessSync:fail unknown error, open "' + target + '"');
        error.errMsg = error.message;
        throw error;
      }
    });
    const out = draftMod.checkPaths(record);
    assert.deepEqual(out.stale, [], target + '：通用错误不得判缺失');
    assert.deepEqual(out.unverified, ['a', 'b'], target + '：两个路径分类必须相同');
  }
  // 页面级：四张中一张报该通用错误 → 四张全保留、提示待核对、零请求。
  global.wx.getFileSystemManager = manager;
  const { page, saved } = await failedBeforePublish(env, ids, 4);
  global.wx.getFileSystemManager = () => ({
    accessSync: filePath => {
      if (filePath !== saved.media[0].path) return;
      const error = new Error('accessSync:fail unknown error, open "/tmp/file not found.jpg"');
      error.errMsg = error.message;
      throw error;
    }
  });
  page.onUnload();
  const opened = await openRecordPage(env, ids);
  global.wx.getFileSystemManager = manager;
  assert.equal(opened.data.media.length, 4, '文件名含缺失短语不得隐藏照片');
  assert.equal(/已失效/.test(opened.data.draftNotice), false);
  assert.equal(opened.data.mediaUnverified, true);
  const calls = env.calls.length;
  await opened.submit();
  await wait(30);
  assert.equal(env.calls.length, calls, '待核对时零请求');

  // 明确 ENOENT 对照：code 与平台原句都仍判缺失。
  global.wx.getFileSystemManager = () => ({
    accessSync: () => { throw Object.assign(new Error('accessSync:fail no such file or directory, open "/tmp/x.jpg"'),
      { errMsg: 'accessSync:fail no such file or directory, open "/tmp/x.jpg"', code: 'ENOENT' }); }
  });
  assert.deepEqual(draftMod.checkPaths(record).stale, ['a', 'b'], 'code=ENOENT 仍判缺失');
  global.wx.getFileSystemManager = () => ({
    accessSync: () => { const error = new Error('accessSync:fail file not found');
      error.errMsg = error.message; throw error; }
  });
  assert.deepEqual(draftMod.checkPaths(record).stale, ['a', 'b'], '标准原因原句仍判缺失');
  global.wx.getFileSystemManager = manager;
});

test('检查项-m 四张缺一张：恢复即告知原选/缺失/剩余，可直接用剩余三张发布', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids, 4);
  const dead = saved.media[3].path;
  env.fileIndex.delete(dead);
  page.onUnload();
  const opened = await openRecordPage(env, ids);
  assert.equal(opened.data.media.length, 3, '确认缺失的条目移出');
  assert.match(opened.data.draftNotice, /本次恢复原有 4 张/);
  assert.match(opened.data.draftNotice, /其中 1 张影像的临时文件已失效、未纳入/);
  assert.match(opened.data.draftNotice, /当前 3 张/);
  // 断言迁移：提示按实际提交条件给出下一步——三张已满足时才允许「用剩余影像发布」。
  assert.match(opened.data.draftNotice, /当前 3 张。可用剩余影像直接发布/);
  assert.match(opened.data.mediaHint, /可以发布/, '三张已满足数量');
  const calls = env.calls.length;
  await opened.submit();
  await wait(220);
  assert.equal(opened.completed, true, JSON.stringify(opened.data.submitError));
  assert.equal(env.storage.uploadCalls.length, 3, '只上传当前三张');
  const records = Object.values(env.db.data.site_records);
  assert.equal(records.length, 1);
  assert.equal(records[0].media.length, 3, '发布记录只有三张');
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).requestId, saved.requestId);
  assert.equal(env.calls.length > calls, true);
});

test('检查项-m2 缺一张后补拍：提示随数量消失，按原编号发布四张', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids, 4);
  env.fileIndex.delete(saved.media[3].path);
  page.onUnload();
  const opened = await openRecordPage(env, ids);
  assert.match(opened.data.draftNotice, /当前 3 张/);
  await opened.capture({ currentTarget: { dataset: { type: 'image' } } });
  await wait(5);
  assert.equal(opened.data.media.length, 4);
  assert.equal(/已失效、未纳入/.test(opened.data.draftNotice), false, '补足后不再要求补拍历史数量');
  await opened.submit();
  await wait(240);
  assert.equal(opened.completed, true, JSON.stringify(opened.data.submitError));
  assert.equal(env.storage.uploadCalls.length, 4);
  const records = Object.values(env.db.data.site_records);
  assert.equal(records.length, 1);
  assert.equal(records[0].media.length, 4, '补拍后发布四张');
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).requestId, saved.requestId);
});

test('检查项-n uploaded/confirmed 主动移除当场拒绝并说明处置，随后仍能完成提交', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await readyRecordPage(env, ids);
  await fillAndCapture(page, 'image', 4);
  // 前三张正常确认，第四张确认被拒：留下 3 条 confirmed 与 1 条 uploaded。
  const detect = env.boundaries.detect.bind(env.boundaries);
  let confirms = 0;
  env.boundaries.detect = async args => {
    confirms += 1;
    if (confirms === 4) return { verdict: 'fail', cleanup: 'CONFIRMED' };
    return detect(args);
  };
  await page.submit();
  await wait(220);
  const failed = JSON.parse(env.drafts.get(DRAFT_KEY));
  assert.equal(failed.state, 'failed');
  assert.deepEqual(failed.uploads.map(row => row.status), ['confirmed', 'confirmed', 'confirmed', 'uploaded']);
  page.onUnload();
  env.boundaries.detect = detect;

  const opened = await openRecordPage(env, ids);
  assert.equal(opened.data.media.length, 4);
  assert.equal(opened.data.uploads.length, 4);
  const diskBefore = env.drafts.get(DRAFT_KEY);
  const calls = env.calls.length;
  for (const [label, index] of [['uploaded', 3], ['confirmed', 0]]) {
    opened.removeMedia({ currentTarget: { dataset: { id: failed.media[index].id } } });
    assert.equal(opened.data.media.length, 4, label + '：条目必须当场保留');
    assert.equal(opened.data.uploads.length, 4, label + '：上传事实必须保留');
    assert.match(opened.data.submitError, /已完成上传/, label);
    assert.match(opened.data.submitError, /不会删除云端文件/, label + '：不得暗示删除云端');
    assert.match(opened.data.submitError, /结束本机失败草稿/, label + '：须给出可行处置');
  }
  assert.equal(env.drafts.get(DRAFT_KEY), diskBefore, '拒绝移除不得写盘');
  assert.equal(env.calls.length, calls, '拒绝移除不得发请求');

  // 重进后事实一致，提交能走完并发布四张（uploaded 那张继续确认，不重传）。
  opened.onUnload();
  const again = await openRecordPage(env, ids);
  assert.equal(again.data.media.length, 4);
  assert.equal(again.data.uploads.length, 4);
  const uploadsBefore = env.storage.uploadCalls.length;
  await again.submit();
  await wait(260);
  assert.equal(again.completed, true, JSON.stringify(again.data.submitError));
  assert.equal(env.storage.uploadCalls.length, uploadsBefore, '已上传的四张不重传');
  const records = Object.values(env.db.data.site_records);
  assert.equal(records.length, 1);
  assert.equal(records[0].media.length, 4);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).requestId, failed.requestId);
});

test('检查项-o 缺项未决：三处提示统一为已暂停，去掉可发布与不可执行的核对指引', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids, 4);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  assert.equal(draftMod.finish(saved.requestId, { state: 'failed',
    uploads: [pendingRowFor(saved.media[3], 3, 'sending')] }), true);
  const disk = JSON.parse(env.drafts.get(DRAFT_KEY));
  env.drafts.set(DRAFT_KEY, JSON.stringify({ ...disk,
    media: disk.media.filter(item => item.id !== saved.media[3].id) }));
  page.onUnload();
  const broken = env.drafts.get(DRAFT_KEY);

  const opened = await openRecordPage(env, ids);
  assert.equal(opened.data.uploadAnomaly, true);
  assert.match(opened.data.mediaHint, /本页已暂停/);
  assert.equal(/可以发布/.test(opened.data.mediaHint), false, '异常态不得提示可以发布');
  assert.match(opened.data.draftNotice, /本页已暂停/);
  assert.equal(/原编号核对/.test(opened.data.draftNotice), false, '本页无该核对操作');
  assert.equal(/可以发布/.test(opened.data.draftNotice), false);

  const calls = env.calls.length;
  const uploadsBefore = env.storage.uploadCalls.length;
  await opened.submit();
  await wait(30);
  assert.equal(env.calls.length, calls, '零请求');
  assert.equal(env.storage.uploadCalls.length, uploadsBefore);
  assert.match(opened.data.submitError, /本页已暂停/);
  assert.match(opened.data.submitError, /保留原始事实/);
  assert.equal(env.drafts.get(DRAFT_KEY), broken, '磁盘事实不得改写');

  opened.onUnload();
  const again = await openRecordPage(env, ids);
  assert.equal(again.data.uploadAnomaly, true);
  assert.match(again.data.mediaHint, /本页已暂停/);
  assert.equal(again.data.uploads.length, 1);
  assert.equal(env.drafts.get(DRAFT_KEY), broken);
});

// ==================== 第36组：缺项提示服从实际条件、结束入口按真实准入、路径不参与判定 ====================
// 依据 docs/Codex集中复核-草稿三轮f2d3843-20261120.md 三项：提示复用提交条件、结束入口复用真实可用状态、
// 缺失与冲突证据只依据原因或结构化字段（可用正在检查的确切路径排除路径参数）。
test('检查项-p 三张缺一剩两张：只提示补拍，不得提示用剩余影像发布', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids, 3);
  env.fileIndex.delete(saved.media[2].path);
  page.onUnload();
  const opened = await openRecordPage(env, ids);
  assert.equal(opened.data.media.length, 2);
  assert.match(opened.data.draftNotice, /本次恢复原有 3 张/);
  assert.match(opened.data.draftNotice, /其中 1 张影像的临时文件已失效、未纳入/);
  assert.match(opened.data.draftNotice, /当前 2 张/);
  assert.match(opened.data.draftNotice, /还不能发布/);
  assert.match(opened.data.draftNotice, /至少拍摄 3 张照片/);
  assert.equal(/可用剩余影像直接发布/.test(opened.data.draftNotice), false, '数量不足不得提示直接发布');
  assert.match(opened.data.mediaHint, /至少拍摄 3 张照片/);
  const calls = env.calls.length;
  await opened.submit();
  await wait(30);
  assert.equal(env.calls.length, calls, '数量不足时零业务请求');

  // 补拍一张达到门槛：缺项句消失，可正常发布三张。
  await opened.capture({ currentTarget: { dataset: { type: 'image' } } });
  await wait(5);
  assert.equal(opened.data.media.length, 3);
  assert.equal(/未纳入/.test(opened.data.draftNotice), false);
  assert.match(opened.data.mediaHint, /可以发布/);
  await opened.submit();
  await wait(220);
  assert.equal(opened.completed, true, JSON.stringify(opened.data.submitError));
  const records = Object.values(env.db.data.site_records);
  assert.equal(records.length, 1);
  assert.equal(records[0].media.length, 3);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).requestId, saved.requestId);
});

test('检查项-q 混合 confirmed 与 sending：移除提示按结束入口真实可用状态', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids, 3);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  assert.equal(draftMod.finish(saved.requestId, { state: 'failed',
    uploads: [uploadRowFor(saved.media[0], 0, 'confirmed'), pendingRowFor(saved.media[1], 1, 'sending')] }), true);
  page.onUnload();
  const opened = await openRecordPage(env, ids);
  assert.equal(opened.data.canFinishDraft, false, '存在未决上传时结束入口不可用');
  const diskBefore = env.drafts.get(DRAFT_KEY);
  const calls = env.calls.length;

  opened.removeMedia({ currentTarget: { dataset: { id: saved.media[0].id } } });
  assert.equal(opened.data.media.length, 3, '已确认条目当场保留');
  assert.equal(opened.data.uploads.length, 2, '上传事实保留');
  assert.match(opened.data.submitError, /已完成上传/);
  // 断言迁移：入口未渲染时改为「本页没有显示该入口 + 重新进入后按届时操作」，不引导点击隐藏按钮。
  assert.match(opened.data.submitError, /没有显示「结束本机失败草稿」入口/);
  assert.match(opened.data.submitError, /重新进入本页后按届时显示的操作继续/);
  assert.equal(/可先「结束本机失败草稿」/.test(opened.data.submitError), false, '不得引导点击隐藏入口');
  assert.match(opened.data.submitError, /原编号核对/);

  opened.removeMedia({ currentTarget: { dataset: { id: saved.media[1].id } } });
  assert.equal(opened.data.media.length, 3, '未决条目同样保留');
  assert.match(opened.data.submitError, /原上传意图/);

  assert.equal(env.drafts.get(DRAFT_KEY), diskBefore, '拒绝移除不得写盘');
  assert.equal(env.calls.length, calls, '拒绝移除不得发请求');
  opened.onUnload();
  const again = await openRecordPage(env, ids);
  assert.equal(again.data.media.length, 3);
  assert.equal(again.data.uploads.length, 2);
  assert.equal(again.data.canFinishDraft, false);
});

test('检查项-r 同一 ENOENT 只换路径文件名结果相同；真实权限/冲突/通用错误保持待核对', async () => {
  const env = setup();
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const manager = global.wx.getFileSystemManager;
  const run = (path, makeError) => {
    global.wx.getFileSystemManager = () => ({ accessSync: () => { throw makeError(path); } });
    const out = draftMod.checkPaths({ media: [{ id: 'm', path }] });
    global.wx.getFileSystemManager = manager;
    return out;
  };
  // 同一 ENOENT、同一缺失原因，只有报错里回显的路径不同。
  const enoent = path => {
    const error = new Error('accessSync:fail no such file or directory, open \'' + path + '\'');
    error.errMsg = error.message;
    error.code = 'ENOENT';
    return error;
  };
  const photo = run('/tmp/photo.jpg', enoent);
  const readonlyName = run('/tmp/read-only.jpg', enoent);
  assert.deepEqual(photo.stale, ['m'], '普通文件名判缺失');
  assert.deepEqual(readonlyName.stale, ['m'], '文件名含 read-only 也必须判缺失');
  assert.deepEqual(readonlyName.unverified, photo.unverified);
  // 无 code 的同句原因也应一致。
  const plain = path => {
    const error = new Error('accessSync:fail no such file or directory, open \'' + path + '\'');
    error.errMsg = error.message;
    return error;
  };
  assert.deepEqual(run('/tmp/photo.jpg', plain).stale, ['m']);
  assert.deepEqual(run('/tmp/read-only.jpg', plain).stale, ['m'], '无 code 时同样不受文件名影响');

  // 真实权限错误（路径含 enoent）→ 待核对。
  assert.deepEqual(run('/tmp/enoent.jpg', path => {
    const error = new Error('accessSync:fail permission denied, open \'' + path + '\'');
    error.errMsg = error.message;
    error.code = 'EACCES';
    return error;
  }).unverified, ['m']);
  // 原因冲突 → 待核对（即使 code=ENOENT）。
  assert.deepEqual(run('/tmp/photo.jpg', path => {
    const error = new Error('accessSync:fail no such file or directory; input/output error, open \'' + path + '\'');
    error.errMsg = error.message;
    error.code = 'ENOENT';
    return error;
  }).unverified, ['m']);
  // 原因无法判断（仅换文件名同样如此）→ 待核对。
  for (const path of ['/tmp/photo.jpg', '/tmp/file not found.jpg']) {
    assert.deepEqual(run(path, target => {
      const error = new Error('accessSync:fail unknown error, open \'' + target + '\'');
      error.errMsg = error.message;
      return error;
    }).unverified, ['m'], path + '：通用错误待核对');
  }
});

// ==================== 第37组：停写时的操作指引、页面停留期间准入变化 ====================
// 依据 docs/Codex集中复核-草稿四轮cb8c845-20261120.md 两项：
// 1) 四张缺一且项目停写：媒体提示与草稿提示都要与禁用的发布按钮一致；
// 2) 打开页面后 sending 变为 confirmed：只有入口已渲染且点击时磁盘准入成立才推荐结束。
test('检查项-s 四张缺一并停写：两处提示都不得再称可发布，提交零请求、磁盘原样', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids, 4);
  env.fileIndex.delete(saved.media[3].path);
  // 恢复之前把项目切到停写：提示必须在知道停写之后重算。
  env.db.data.projects[ids.projectId].scheduleWriteMode = 'maintenance';
  page.onUnload();
  const opened = await openRecordPage(env, ids);
  assert.equal(opened.data.writableBlocked, true, '停写时发布按钮禁用');
  assert.equal(opened.data.media.length, 3);
  assert.match(opened.data.draftNotice, /本次恢复原有 4 张/);
  assert.match(opened.data.draftNotice, /其中 1 张影像的临时文件已失效、未纳入/);
  assert.match(opened.data.draftNotice, /当前 3 张/);
  assert.match(opened.data.draftNotice, /不能发布/, '停写时不得称可发布');
  assert.equal(/可用剩余影像直接发布/.test(opened.data.draftNotice), false);
  assert.match(opened.data.mediaHint, /不能发布/, '媒体提示与禁用按钮一致');
  assert.equal(/可以发布/.test(opened.data.mediaHint), false);
  assert.match(opened.data.error, /维护|停写|不可写/);

  const before = env.drafts.get(DRAFT_KEY);
  const calls = env.calls.length;
  const uploadsBefore = env.storage.uploadCalls.length;
  await opened.submit();
  await wait(40);
  assert.equal(env.calls.length, calls, '停写时提交零业务请求');
  assert.equal(env.storage.uploadCalls.length, uploadsBefore);
  assert.equal(env.drafts.get(DRAFT_KEY), before, '停写时磁盘原样');
  assert.match(opened.data.submitError, /维护|停写|不可写/);

  // 恢复可写后重新进入：提示恢复为可发布，并可知情使用剩余三张。
  env.db.data.projects[ids.projectId].scheduleWriteMode = 'ready';
  opened.onUnload();
  const resumed = await openRecordPage(env, ids);
  assert.equal(resumed.data.writableBlocked, false);
  assert.match(resumed.data.mediaHint, /可以发布/);
  assert.match(resumed.data.draftNotice, /当前 3 张。可用剩余影像直接发布/);
  await resumed.submit();
  await wait(240);
  assert.equal(resumed.completed, true, JSON.stringify(resumed.data.submitError));
  const records = Object.values(env.db.data.site_records);
  assert.equal(records.length, 1);
  assert.equal(records[0].media.length, 3);
  assert.equal(JSON.parse(env.drafts.get(DRAFT_KEY)).requestId, saved.requestId);
});

test('检查项-t 页面停留期间 sending 变为 confirmed：入口未渲染时不得引导点击', async () => {
  const env = setup(); const ids = await seed(env);
  const { page, saved } = await failedBeforePublish(env, ids, 3);
  const draftMod = require('../miniprogram/utils/site-record-draft');
  assert.equal(draftMod.finish(saved.requestId, { state: 'failed',
    uploads: [uploadRowFor(saved.media[0], 0, 'confirmed'), pendingRowFor(saved.media[1], 1, 'sending')] }), true);
  page.onUnload();
  const opened = await openRecordPage(env, ids);
  assert.equal(opened.data.canFinishDraft, false, '打开时发送未决，结束入口不渲染');
  assert.equal(opened.data.uploads.length, 2);

  // 页面停留期间：另一处把 sending 推进为 confirmed（真实写盘，仍属同一请求）。
  assert.equal(draftMod.finish(saved.requestId, { uploads: [
    uploadRowFor(saved.media[0], 0, 'confirmed'), uploadRowFor(saved.media[1], 1, 'confirmed')] }), true);
  const diskAfter = env.drafts.get(DRAFT_KEY);
  const calls = env.calls.length;

  opened.removeMedia({ currentTarget: { dataset: { id: saved.media[0].id } } });
  assert.equal(opened.data.media.length, 3, '条目保留');
  assert.equal(opened.data.uploads.length, 2, '上传行保留');
  assert.match(opened.data.submitError, /已完成上传/);
  assert.match(opened.data.submitError, /没有显示「结束本机失败草稿」入口/, '按钮未渲染时不得推荐点击');
  assert.equal(/可先「结束本机失败草稿」/.test(opened.data.submitError), false);
  assert.match(opened.data.submitError, /重新进入本页后按届时显示的操作继续/);
  assert.equal(env.drafts.get(DRAFT_KEY), diskAfter, '拒绝移除不得写盘');
  assert.equal(env.calls.length, calls, '拒绝移除不得发请求');

  // 重新进入：入口此时可见，提示才推荐结束；真正结束仍走一次完整准入校验。
  opened.onUnload();
  const again = await openRecordPage(env, ids);
  assert.equal(again.data.canFinishDraft, true, '重进后入口可见');
  again.removeMedia({ currentTarget: { dataset: { id: saved.media[0].id } } });
  assert.match(again.data.submitError, /可先「结束本机失败草稿」/);
  assert.equal(again.data.media.length, 3);
  again.finishFailedDraft();
  const modal = env.modals[env.modals.length - 1];
  assert.equal(modal.title, '结束本机失败草稿');
  modal.success({ confirm: true });
  assert.equal(again.data.draftFinished, true, '真正结束仍通过准入与归档校验');
  assert.equal(env.drafts.has(DRAFT_KEY), false);
  assert.ok(archiveEntries(env)[saved.requestId]);
});

// ==================== 第38组：停写重进保留「上一次结束待确认」说明 ====================
// 依据 docs/Codex集中复核-草稿五轮e5fcec0-20261120.md：停写分支用普通草稿字段重算提示，
// 会把这处恢复分支直接给出的核对说明覆盖成空字符串。
test('停写重进仍显示上一次结束待确认说明与结束入口，存储与请求不变', async () => {
  const env = setup(); const ids = await seed(env);
  const { saved } = await releasedPending(env, ids);

  // 可写重进：说明与入口同时出现。
  const writable = await openRecordPage(env, ids);
  assert.equal(writable.data.writableBlocked, false);
  assert.equal(writable.data.canFinishDraft, true);
  assert.match(writable.data.draftNotice, /上一次「结束本机草稿」未确认完成/);
  assert.match(writable.data.draftNotice, /请再次确认完成核对后/);
  const notice = writable.data.draftNotice;
  writable.onUnload();

  // 同一份本机存储切到停写后重进。
  env.db.data.projects[ids.projectId].scheduleWriteMode = 'maintenance';
  const runtimeBefore = env.drafts.get(RUNTIME_KEY);
  const archiveBefore = env.drafts.get(ARCHIVE_KEY);
  const beforeLoad = env.calls.length;
  const stopped = await openRecordPage(env, ids);
  await wait(20);
  const loaded = env.calls.slice(beforeLoad).map(row => row.data.action);
  assert.deepEqual(loaded, ['getSiteRecordContext'], '进页只有一次上下文读取');
  assert.equal(stopped.data.writableBlocked, true, '停写仍禁止发布');
  assert.equal(stopped.data.canFinishDraft, true, '结束入口仍显示');
  assert.equal(stopped.data.draftNotice, notice, '待确认说明不得被停写分支清空');
  assert.match(stopped.data.draftNotice, /快照已在|快照已保留/);
  assert.equal(stopped.data.media.length, 0, '活动槽为空，无普通草稿内容');
  assert.equal(env.drafts.has(DRAFT_KEY), false, '活动槽仍空');
  assert.equal(env.drafts.get(RUNTIME_KEY), runtimeBefore, '解除标记原样');
  assert.equal(env.drafts.get(ARCHIVE_KEY), archiveBefore, '原编号快照原样');

  // 停写时提交仍零业务请求。
  const calls = env.calls.length;
  const uploadsBefore = env.storage.uploadCalls.length;
  await stopped.submit();
  await wait(30);
  assert.equal(env.calls.length, calls, '停写提交零业务请求');
  assert.equal(env.storage.uploadCalls.length, uploadsBefore);
  assert.match(stopped.data.submitError, /维护|停写|不可写|不能上传或发布/);
  assert.equal(env.drafts.get(RUNTIME_KEY), runtimeBefore, '提交被拦后标记原样');

  // 真正结束仍走现有准入与归档校验。
  stopped.finishFailedDraft();
  const modal = env.modals[env.modals.length - 1];
  assert.equal(modal.title, '完成上次未确认的结束');
  modal.success({ confirm: true });
  assert.equal(stopped.data.draftFinished, true, '停写不阻断本机结束核对');
  assert.equal(runtimeOf(env).release.phase, 'RELEASED');
  assert.ok(archiveEntries(env)[saved.requestId], '快照保留');
});

// ==================== 第39组：管家查看当天各工种上传情况 ====================
// 依据 docs/CodeBuddy任务-管家当日工种上传情况-20261120.md：
// 服务端在 getSiteRecordContext 里附带可选的当日汇总（仅有效管家），项目页按汇总展示；
// 不按记录列表首页推算，缺汇总或读取失败不得显示成已确认的零。
async function addReportWorker(env, ids, openid, trade) {
  const invitation = await env.call('openid-manager', 'createInvitation',
    { projectId: ids.projectId, role: '师傅', trades: [trade] });
  await env.call(openid, 'applyInvitation', { invitationCode: invitation.invitationCode });
  const worker = await env.call(openid, 'identify');
  const number = await env.call(openid, 'requestBindingNumber');
  await env.call('openid-manager', 'approveInvitation', { projectId: ids.projectId,
    invitationId: invitation.invitationId, applicantNumber: number.bindingNumber });
  return worker.userId;
}
const REPORT_STAGES = { 泥瓦: '泥瓦铺贴', 木工: '木工施工', 水电: '水电隐蔽工程' };
async function addReportSchedule(env, ids, { trade, workerUserId, requestId, restDays = [] }) {
  const created = await env.call('openid-manager', 'createSchedule', {
    projectId: ids.projectId, requestId,
    form: { stage: REPORT_STAGES[trade] || '竣工验收与交付', trade, workerUserId,
      startDate: TODAY, endDate: '2026-11-06', expectedDate: '2026-11-06',
      restDays, content: `${trade}施工内容（合成）` }
  });
  return created.scheduleId;
}
async function publishForTrade(env, ids, who, requestId, scheduleId, trade) {
  const assets = await directUpload(env, ids, who, requestId, { scheduleId, trade });
  return directPublish(env, ids, who, requestId, assets, { scheduleId, trade });
}
async function openReportPage(env, ids, openid = 'openid-manager') {
  installSiteProof([ids.projectId]);
  env.setOpenid(openid);
  const page = loadPage('project/project.js');
  page.onLoad({ id: ids.projectId, mode: 'site' });
  page.onShow(); await wait();
  return page;
}

test('管家汇总：水电已发布、泥瓦应报未发、木工休息 → 应报2已报1待报1', async () => {
  const env = setup(); const ids = await seed(env);
  const tileUser = await addReportWorker(env, ids, 'openid-tile', '泥瓦');
  await addReportSchedule(env, ids, { trade: '泥瓦', workerUserId: tileUser, requestId: 'req-sch-tile' });
  const woodUser = await addReportWorker(env, ids, 'openid-wood', '木工');
  await addReportSchedule(env, ids, { trade: '木工', workerUserId: woodUser,
    requestId: 'req-sch-wood', restDays: [TODAY] });
  await publishForTrade(env, ids, 'openid-worker', 'req-report-water', ids.scheduleId, '水电');

  const page = await openReportPage(env, ids, 'openid-manager');
  assert.equal(page.data.reportState, 'ready', '管家必须拿到当日汇总');
  const report = page.data.todayReport;
  assert.equal(report.date, TODAY);
  assert.equal(report.dueCount, 2);
  assert.equal(report.doneCount, 1);
  assert.equal(report.pendingCount, 1);
  assert.deepEqual(report.trades.map(item => item.trade).sort(), ['水电', '泥瓦'].sort());
  assert.equal(report.trades.find(item => item.trade === '水电').state, 'updated');
  assert.equal(report.trades.find(item => item.trade === '泥瓦').state, 'pending');
  assert.equal(report.trades.some(item => item.trade === '木工'), false, '休息工种不进入应报');
  // 模板条件：仅 ready 时展示，并区分已更新/待更新与空态。
  const wxml = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/project/project.wxml'), 'utf8');
  assert.ok(wxml.includes("reportState === 'ready'"));
  assert.ok(wxml.includes('应报 {{todayReport.dueCount}}'));
  assert.ok(wxml.includes("row.state === 'updated' ? '已更新' : '待更新'"));
  assert.ok(wxml.includes('今天没有应报工种'));
  // 原有成员查看能力保留：记录列表仍在。
  assert.equal(page.data.siteRecordsEnabled, true);
  assert.equal(page.data.siteRecords.length, 1);
});

test('汇总去重与排除：同工种多条只计一次，巡检/昨日/其他项目不计，分页不改汇总', async () => {
  const env = setup(); const ids = await seed(env);
  const tileUser = await addReportWorker(env, ids, 'openid-tile', '泥瓦');
  await addReportSchedule(env, ids, { trade: '泥瓦', workerUserId: tileUser, requestId: 'req-sch-tile' });
  // 同工种第二名师傅 + 同日重复发布：都只计一次。
  // 同一工种同日只能有一条有效安排，第二名水电师傅复用同一条安排发布。
  await addReportWorker(env, ids, 'openid-water2', '水电');
  await publishForTrade(env, ids, 'openid-worker', 'req-report-water-a', ids.scheduleId, '水电');
  await publishForTrade(env, ids, 'openid-water2', 'req-report-water-b', ids.scheduleId, '水电');
  await publishForTrade(env, ids, 'openid-worker', 'req-report-water-c', ids.scheduleId, '水电');
  // 巡检（非 worker 类别）、昨日记录、其他项目的记录都不能补齐泥瓦。
  env.db.data.site_records.sr_synthetic_inspection = { _id: 'sr_synthetic_inspection',
    projectId: ids.projectId, kind: 'inspection', date: TODAY,
    scheduleSnapshot: { trade: '泥瓦' } };
  env.db.data.site_records.sr_synthetic_yesterday = { _id: 'sr_synthetic_yesterday',
    projectId: ids.projectId, kind: 'worker', date: '2026-11-03',
    scheduleSnapshot: { trade: '泥瓦' } };
  env.db.data.site_records.sr_synthetic_foreign = { _id: 'sr_synthetic_foreign',
    projectId: 'p_synthetic_other_project', kind: 'worker', date: TODAY,
    scheduleSnapshot: { trade: '泥瓦' } };
  // 另有 25 条与应报无关的记录（油漆不在当天应报列表），把记录列表首页填满。
  for (let i = 0; i < 25; i += 1) {
    env.db.data.site_records['sr_page_' + i] = { _id: 'sr_page_' + i, projectId: ids.projectId,
      kind: 'worker', date: TODAY, publishedAt: 'synthetic-' + String(i).padStart(2, '0'),
      media: [], scheduleSnapshot: { version: 1, trade: '油漆' } };
  }

  const page = await openReportPage(env, ids, 'openid-manager');
  assert.equal(page.data.todayReport.dueCount, 2);
  assert.equal(page.data.todayReport.doneCount, 1, '多条水电记录只计一个工种');
  assert.equal(page.data.todayReport.pendingCount, 1, '无关记录不能补齐泥瓦');
  assert.equal(page.data.todayReport.trades.find(item => item.trade === '泥瓦').state, 'pending');

  // 记录列表翻页：首页只有 20 条，汇总仍按全量计算。
  assert.equal(page.data.siteRecords.length, 20);
  assert.equal(page.data.recordPagination.hasMore, true);
  assert.equal(page.data.todayReport.doneCount, 1);
  assert.equal(page.data.todayReport.pendingCount, 1);
});

test('无应报工种显示空态；非管家缺汇总不显示零值', async () => {
  const env = setup(); const ids = await seed(env);
  // 休息／停工日：唯一安排今天休息。
  env.db.data.schedules[ids.scheduleId].restDays = [TODAY];
  const rest = await openReportPage(env, ids, 'openid-manager');
  assert.equal(rest.data.reportState, 'ready');
  assert.equal(rest.data.todayReport.dueCount, 0);
  assert.equal(rest.data.todayReport.doneCount, 0);
  assert.equal(rest.data.todayReport.pendingCount, 0);
  assert.deepEqual(rest.data.todayReport.trades, []);
  // 取消与日期范围外同样不计。
  env.db.data.schedules[ids.scheduleId].restDays = [];
  env.db.data.schedules[ids.scheduleId].status = 'cancelled';
  const cancelled = await openReportPage(env, ids, 'openid-manager');
  assert.equal(cancelled.data.todayReport.dueCount, 0, '取消的安排不计');
  env.db.data.schedules[ids.scheduleId].status = 'active';
  env.db.data.schedules[ids.scheduleId].startDate = '2026-11-10';
  const future = await openReportPage(env, ids, 'openid-manager');
  assert.equal(future.data.todayReport.dueCount, 0, '日期范围外不计');
  env.db.data.schedules[ids.scheduleId].startDate = TODAY;

  // 纯师傅：服务端不附带汇总，页面按未知处理，不显示零值。
  const worker = await openReportPage(env, ids, 'openid-worker');
  assert.equal(worker.data.todayReport, null);
  assert.equal(worker.data.reportState, 'unknown');
  assert.equal(worker.data.siteRecordsEnabled, true, '成员查看能力保留');

  // 旧响应缺少汇总：即使请求成功也按未知处理，不得补成零。
  const original = global.wx.cloud.callFunction;
  global.wx.cloud.callFunction = async args => {
    const response = await original(args);
    if (args.data.action === 'getSiteRecordContext' && response && response.result) {
      const copy = { ...response.result };
      delete copy.todayReport;
      return { ...response, result: copy };
    }
    return response;
  };
  try {
    const legacy = await openReportPage(env, ids, 'openid-manager');
    assert.equal(legacy.data.todayReport, null);
    assert.equal(legacy.data.reportState, 'unknown');
    assert.equal(legacy.data.siteRecordsEnabled, true);
  } finally { global.wx.cloud.callFunction = original; }
});

test('管家资格、兼任与失效：兼任同时可用、纯管家可见、失权清空旧汇总且零副作用', async () => {
  const env = setup(); const ids = await seed(env);
  const tileUser = await addReportWorker(env, ids, 'openid-tile', '泥瓦');
  await addReportSchedule(env, ids, { trade: '泥瓦', workerUserId: tileUser, requestId: 'req-sch-tile' });
  await publishForTrade(env, ids, 'openid-worker', 'req-report-water', ids.scheduleId, '水电');
  // 兼任：把师傅同时指定为管家。
  const workerNumber = (await env.call('openid-worker', 'requestBindingNumber')).bindingNumber;
  await env.call('openid-owner', 'assignManager',
    { projectId: ids.projectId, bindingNumber: workerNumber });

  const beforeCalls = env.calls.length;
  const beforeUploads = env.storage.uploadCalls.length;
  const both = await openReportPage(env, ids, 'openid-worker');
  assert.equal(both.data.isWorker, true, '兼任保留师傅能力');
  assert.equal(both.data.postOptions.length >= 1, true, '本人安排仍在');
  assert.equal(both.data.reportState, 'ready', '兼任管家也能看到汇总');
  assert.equal(both.data.todayReport.pendingCount, 1);
  // 只读：仅上下文与列表两个读取动作，无取链、上传、发布。
  const actions = env.calls.slice(beforeCalls).map(row => row.data.action);
  assert.deepEqual([...new Set(actions)].sort(), ['getSiteRecordContext', 'listSiteRecords']);
  assert.equal(env.storage.uploadCalls.length, beforeUploads);
  assert.equal(actionCount(env, 'getSiteRecordMediaAccess'), 0);
  assert.equal(actionCount(env, 'publishSiteRecord'), 0);

  // 纯管家（seed 中的 manager）可见；失权后旧汇总清空。
  const managerPage = await openReportPage(env, ids, 'openid-manager');
  assert.equal(managerPage.data.reportState, 'ready');
  env.db.data.project_members[memberRow(env, ids.managerUserId)].status = 'left';
  managerPage.onShow(); await wait();
  assert.equal(managerPage.data.todayReport, null, '失权后不得残留旧汇总');
  assert.equal(managerPage.data.reportState, 'unknown');
  assert.equal(managerPage.data.siteRecordsEnabled, false);
});

test('切换项目清除旧汇总：另一项目的读取不会复用上一个项目的数字', async () => {
  const env = setup(); const ids = await seed(env);
  const tileUser = await addReportWorker(env, ids, 'openid-tile', '泥瓦');
  await addReportSchedule(env, ids, { trade: '泥瓦', workerUserId: tileUser, requestId: 'req-sch-tile' });
  const page = await openReportPage(env, ids, 'openid-manager');
  assert.equal(page.data.todayReport.dueCount, 2);
  // 同一页面实例切到未配置的另一个项目：入口不允许，旧汇总必须清空。
  page.projectId = 'p_synthetic_other_project';
  page.onShow(); await wait();
  assert.equal(page.data.todayReport, null);
  assert.equal(page.data.reportState, 'unknown');
  assert.equal(page.data.siteRecords.length, 0);
});

// ==================== 第40组：汇总跟随当前入口与失权，旧响应不恢复卡片 ====================
// 依据 docs/Codex集中复核-管家当日工种汇总6c3dc31-20261120.md 的两处页面状态：
// 一、普通刷新在响应返回前关闭入口，写回前必须按当前入口处理（与看图返回共用同一处校验）；
// 二、加载更多、查看影像的确定失权分支清空项目时，同步清除汇总。
// 复用的是页面已有入口判断与清空分支，不新增任何业务请求。
function reportCardShown(page) {
  // 与 project.wxml 一致：项目仍在、记录区已开、切到现场记录页且汇总 ready 时才渲染卡片。
  return !!page.data.project && page.data.siteRecordsEnabled === true &&
    page.data.tab === 'records' && page.data.reportState === 'ready' && !!page.data.todayReport;
}
function entryProof() {
  return require.cache[require.resolve('../miniprogram/config/site-record-proof')].exports;
}
async function seedReportWithImages(env, ids) {
  const tileUser = await addReportWorker(env, ids, 'openid-tile', '泥瓦');
  await addReportSchedule(env, ids, { trade: '泥瓦', workerUserId: tileUser, requestId: 'req-sch-tile' });
  return publishWithImages(env, ids, 'req-report-water');
}

test('汇总刷新：上下文与列表发出后入口关闭，旧响应不恢复卡片与记录区', async () => {
  const env = setup(); const ids = await seed(env);
  await seedReportWithImages(env, ids);
  const page = await openReportPage(env, ids, 'openid-manager');
  page.setData({ tab: 'records' });
  assert.equal(page.data.reportState, 'ready');
  assert.equal(page.data.todayReport.doneCount, 1);
  assert.equal(reportCardShown(page), true, '对照：入口有效时卡片显示');

  // 对照：入口仍开时的普通刷新照常写回汇总与记录。
  page.onShow(); await wait(40);
  assert.equal(page.data.reportState, 'ready');
  assert.equal(page.data.siteRecords.length, 1);
  assert.equal(reportCardShown(page), true);

  const proof = entryProof();
  const enabled = proof.enabled;
  const before = env.calls.length;
  env.holdAction('getSiteRecordContext');
  page.onShow();
  await wait(30);
  assert.equal(env.held(), true, '上下文响应已暂扣在返回前');
  // 同一模块对象：页面与客户端持有的入口配置同步变为关闭。
  proof.enabled = false;
  try {
    env.release();
    await wait(80);
    assert.equal(page.data.project, null, '旧响应不得恢复项目');
    assert.equal(page.data.siteRecordsEnabled, false);
    assert.equal(page.data.siteRecords.length, 0, '旧响应不得恢复现场记录区');
    assert.equal(page.data.recordPagination.hasMore, false);
    assert.equal(page.data.mediaRestorePending, false);
    assert.equal(page.data.todayReport, null, '关闭后汇总保持空值');
    assert.equal(page.data.reportState, 'unknown');
    assert.equal(reportCardShown(page), false, '旧响应不得恢复汇总卡片');
    assert.match(page.data.error, /入口/);
    const actions = env.calls.slice(before).map(row => row.data.action).sort();
    assert.deepEqual(actions, ['getSiteRecordContext', 'listSiteRecords'],
      '写回前只复用本地入口判断，不追加业务请求');
  } finally { proof.enabled = enabled; }
});

test('汇总翻页：正常翻页保留有效汇总，确定失权清空项目时一并清除', async () => {
  const env = setup(); const ids = await seed(env);
  await seedReportWithImages(env, ids);
  for (let i = 0; i < 45; i += 1) {
    env.db.data.site_records['sr_flow_' + i] = { _id: 'sr_flow_' + i, projectId: ids.projectId,
      kind: 'worker', date: TODAY, publishedAt: 'synthetic-' + String(i).padStart(2, '0'),
      media: [], scheduleSnapshot: { version: 1, trade: '油漆' } };
  }
  const page = await openReportPage(env, ids, 'openid-manager');
  page.setData({ tab: 'records' });
  assert.equal(page.data.siteRecords.length, 20);
  assert.equal(page.data.recordPagination.hasMore, true);
  assert.equal(page.data.todayReport.dueCount, 2);
  assert.equal(reportCardShown(page), true);

  // 对照：正常翻页只追加记录，汇总按全量口径原样保留。
  await page.loadMoreSiteRecords(); await wait(30);
  assert.equal(page.data.siteRecords.length, 40);
  assert.equal(page.data.recordPagination.hasMore, true);
  assert.equal(page.data.todayReport.doneCount, 1);
  assert.equal(page.data.todayReport.pendingCount, 1);
  assert.equal(page.data.reportState, 'ready');
  assert.equal(reportCardShown(page), true);

  // 确定失权：服务端拒绝，页面按入口错误清空展示。
  env.db.data.project_members[memberRow(env, ids.managerUserId)].status = 'left';
  await page.loadMoreSiteRecords(); await wait(40);
  assert.equal(page.data.project, null);
  assert.equal(page.data.siteRecordsEnabled, false);
  assert.equal(page.data.siteRecords.length, 0);
  assert.equal(page.data.recordLoading, false);
  assert.equal(page.data.todayReport, null, '失权后不得残留旧汇总');
  assert.equal(page.data.reportState, 'unknown');
  assert.equal(reportCardShown(page), false);
  assert.match(page.data.error, /不是该项目成员/);
});

test('汇总看影像：确定失权清空项目时一并清除汇总', async () => {
  const env = setup(); const ids = await seed(env);
  const published = await seedReportWithImages(env, ids);
  const page = await openReportPage(env, ids, 'openid-manager');
  page.setData({ tab: 'records' });
  assert.equal(page.data.reportState, 'ready');
  assert.equal(page.data.todayReport.doneCount, 1);
  assert.equal(reportCardShown(page), true);

  // 对照：有效成员取链成功，汇总与卡片仍在。
  await page.loadMedia(mediaEvent(published.recordId)); await wait(30);
  assert.equal((page.data.siteRecords[0].mediaRows || []).length, 3);
  assert.equal(page.data.reportState, 'ready');
  assert.equal(reportCardShown(page), true);

  env.db.data.project_members[memberRow(env, ids.managerUserId)].status = 'left';
  await page.loadMedia(mediaEvent(published.recordId)); await wait(30);
  assert.equal(page.data.project, null);
  assert.equal(page.data.siteRecordsEnabled, false);
  assert.equal(page.data.siteRecords.length, 0);
  assert.equal(page.data.todayReport, null, '取链失权后不得残留旧汇总');
  assert.equal(page.data.reportState, 'unknown');
  assert.equal(reportCardShown(page), false);
  assert.match(page.data.error, /不是该项目成员/);
});

// ==================== 第41组：管家当日工种上报独立只读入口 ====================
// 依据 docs/CodeBuddy任务-管家当日汇总独立只读入口-20261122.md：
// 首页允许项目旁点「今日工种上报」→ 现有项目页只读汇总视图 → 真实客户端 → memberAccess 导出 main
// → 现有服务与内存库。媒体固化用真实默认关闭配置（media-config.js enabled:false）。
const MEMBER_ACCESS_DIR = path.join(__dirname, '../cloudfunctions/memberAccess');

// 用真实导出的 main 装配：只替换微信 SDK 边界与数据库对象，业务/媒体门槛/服务均为产品代码。
// wx-server-sdk 替身只提供 init/DYNAMIC_CURRENT_ENV/database/getWXContext/getTempFileURL。
function mainHarness(env) {
  const { APPID } = require('../cloudfunctions/memberAccess/service');
  const identity = { openid: 'openid-owner' };
  const originalSetOpenid = env.setOpenid;
  env.setOpenid = who => { identity.openid = who; return originalSetOpenid(who); };
  const originalCall = env.call;
  env.call = (who, action, body) => { identity.openid = who; return originalCall(who, action, body); };
  const calls = [];
  const logs = [];
  const exports = {};
  const shim = {
    DYNAMIC_CURRENT_ENV: 'synthetic-dynamic-env',
    init() {},
    database: () => env.db,
    getWXContext: () => ({ APPID, OPENID: identity.openid, ENV: TARGET_ENV }),
    getTempFileURL: async () => ({ fileList: [] })
  };
  const source = fs.readFileSync(path.join(MEMBER_ACCESS_DIR, 'index.js'), 'utf8');
  vm.runInNewContext(source, {
    exports,
    require(name) {
      if (name === 'wx-server-sdk') return shim;
      if (name.startsWith('./')) return require(path.join(MEMBER_ACCESS_DIR, name));
      return require(name);
    },
    // 与实际入口一致：环境号只取运行时变量；本地替身固定为合成环境。
    process: { env: { TCB_ENV: TARGET_ENV } },
    console: { error: (...args) => logs.push(args.join(' ')) }
  });
  return {
    calls, logs,
    async invoke(data) { calls.push(data); return await exports.main(data); }
  };
}

// 只把汇总动作接到导出 main；其余动作仍走原替身，便于断言「没有被发出」。
function routeTodayReport(harness, options = {}) {
  const original = global.wx.cloud.callFunction;
  const stats = { sent: 0 };
  const pending = [];
  global.wx.cloud.callFunction = async args => {
    const data = args && args.data;
    if (!data || data.action !== 'getTodayTradeReport') return original(args);
    stats.sent += 1;
    if (options.fail) {
      return { result: { ok: false, code: 'SERVER_ERROR', message: '云端处理失败，请稍后重试。' } };
    }
    let out = await harness.invoke(data);
    if (options.mutate) out = options.mutate(out, stats.sent);
    // 与真实 callFunction 一致：结果放在 response.result 里。
    if (!options.hold) return { result: out };
    return await new Promise(resolve => pending.push({ out, resolve }));
  };
  return {
    stats,
    // 默认按发送顺序放行最早一笔；指定下标可先放行较新的回包，用于验证旧回包不覆盖新结果。
    release(index = 0) {
      const [item] = pending.splice(index, 1);
      if (item) item.resolve({ result: item.out });
      return !!item;
    },
    restore() { global.wx.cloud.callFunction = original; }
  };
}

async function openReportView(env, ids, openid = 'openid-manager') {
  installSiteProof([ids.projectId]);
  env.setOpenid(openid);
  const page = loadPage('project/project.js');
  page.onLoad({ id: ids.projectId, mode: 'report' });
  page.onShow();
  await wait(60);
  return page;
}

function reportViewShown(page) {
  // 与 project.wxml 的只读视图一致：reportMode 且拿到项目与 ready 汇总时才渲染数字。
  return page.data.reportMode === true && !!page.data.reportProject &&
    page.data.reportState === 'ready' && !!page.data.todayReport;
}
const FORBIDDEN_ACTIONS = ['getSiteRecordContext', 'listSiteRecords', 'getSiteRecordMediaAccess',
  'getSiteRecord', 'publishSiteRecord', 'prepareSiteMediaUpload',
  'confirmSiteMediaUpload', 'getSiteMediaUploadResult'];

// 导出 main 不接收测试时钟（产品不改），业务日取机器当前北京时间；本组据此把合成安排
// 对齐到该业务日，并按同一日期写入合成记录，其余断言仍按服务端返回的实际日期核对。
const REAL_TODAY = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
function alignSchedulesToRealToday(env) {
  for (const row of Object.values(env.db.data.schedules || {})) {
    row.startDate = REAL_TODAY;
    row.endDate = REAL_TODAY;
  }
}
function addRealTodayRecord(env, ids, { id, trade }) {
  env.db.data.site_records[id] = { _id: id, projectId: ids.projectId, kind: 'worker',
    date: REAL_TODAY, publishedAt: `${REAL_TODAY} 09:00:00`,
    scheduleSnapshot: { version: 1, trade }, media: [] };
}

test('只读入口：一次点击经导出 main 看到泥瓦 1/0/1，仅一笔汇总请求且零列表/媒体/写入', async () => {
  const env = setup(); const ids = await seed(env);
  const tileUser = await addReportWorker(env, ids, 'openid-tile', '泥瓦');
  await addReportSchedule(env, ids, { trade: '泥瓦', workerUserId: tileUser, requestId: 'req-sch-tile' });
  // 只保留泥瓦当天应报：示例水电安排取消，并把日期对齐到 main 使用的业务日。
  env.db.data.schedules[ids.scheduleId].status = 'cancelled';
  alignSchedulesToRealToday(env);
  const harness = mainHarness(env);
  const route = routeTodayReport(harness);
  try {
    const beforeWrites = env.db.touched.size;
    const beforeUploads = env.storage.uploadCalls.length;
    const page = await openReportView(env, ids, 'openid-manager');
    assert.equal(page.data.reportMode, true);
    assert.equal(page.data.reportState, 'ready');
    assert.equal(page.data.reportProject.id, ids.projectId);
    assert.equal(page.data.reportDate, REAL_TODAY);
    assert.equal(page.data.todayReport.dueCount, 1, '当天只有泥瓦应报');
    assert.equal(page.data.todayReport.doneCount, 0);
    assert.equal(page.data.todayReport.pendingCount, 1);
    assert.deepEqual(page.data.todayReport.trades, [{ trade: '泥瓦', state: 'pending' }]);
    assert.equal(reportViewShown(page), true, '卡片按模板条件显示');
    // 只读视图不持有列表、影像或发布能力。
    assert.equal(page.data.siteRecords.length, 0);
    assert.equal(page.data.siteRecordsEnabled, false);
    assert.equal(page.data.recordMode, false);
    assert.equal(page.data.mediaRules, undefined, '不接收媒体上下文');
    // 请求：一笔汇总经导出 main，其他动作一个都没有。
    assert.deepEqual(harness.calls.map(row => row.action), ['getTodayTradeReport']);
    assert.equal(harness.calls[0].projectId, ids.projectId);
    assert.equal(route.stats.sent, 1);
    const actions = env.calls.map(row => row.data.action);
    for (const name of FORBIDDEN_ACTIONS) {
      assert.equal(actions.includes(name), false, `${name} 不得发出`);
    }
    assert.equal(env.storage.uploadCalls.length, beforeUploads, '零上传');
    assert.equal(env.db.touched.size, beforeWrites, '只读请求零业务写入');
    // 对照：同一导出 main、同一关闭配置下，媒体上下文仍按原门槛拒绝；汇总入口是独立只读动作。
    const denied = await harness.invoke({ action: 'getSiteRecordContext', projectId: ids.projectId });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'ENTRY_DISABLED');
  } finally { route.restore(); }
});

test('真零与未知：无应报为 0/0/0；缺汇总或不自洽一律 unknown；纯师傅不可看', async () => {
  const env = setup(); const ids = await seed(env);
  // 唯一安排今天休息：没有应报工种，这是服务端确认过的零。
  alignSchedulesToRealToday(env);
  env.db.data.schedules[ids.scheduleId].restDays = [REAL_TODAY];
  const harness = mainHarness(env);
  const route = routeTodayReport(harness);
  try {
    const zero = await openReportView(env, ids, 'openid-manager');
    assert.equal(zero.data.reportState, 'ready');
    assert.deepEqual(
      [zero.data.todayReport.dueCount, zero.data.todayReport.doneCount, zero.data.todayReport.pendingCount],
      [0, 0, 0]);
    assert.deepEqual(zero.data.todayReport.trades, []);
    const wxml = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/project/project.wxml'), 'utf8');
    assert.ok(wxml.includes('今天没有应报工种'), '空态文案存在');
    assert.ok(wxml.includes("reportState === 'ready'"));
  } finally { route.restore(); }

  // 不自洽的响应：只显示未知，不把篡改后的数字当结果。
  const tampered = routeTodayReport(harness, { mutate: out => {
    if (out && out.ok) out.todayReport = { ...out.todayReport, doneCount: 3 };
    return out;
  } });
  try {
    const bad = await openReportView(env, ids, 'openid-manager');
    assert.equal(bad.data.reportState, 'unknown');
    assert.equal(bad.data.todayReport, null);
    assert.equal(bad.data.reportProject, null);
    assert.equal(reportViewShown(bad), false);
  } finally { tampered.restore(); }

  // 缺少汇总字段：客户端判为响应不完整，同样未知。
  const missing = routeTodayReport(harness, { mutate: out => {
    if (out && out.ok) { const copy = { ...out }; delete copy.todayReport; return copy; }
    return out;
  } });
  try {
    const gap = await openReportView(env, ids, 'openid-manager');
    assert.equal(gap.data.reportState, 'unknown');
    assert.equal(gap.data.todayReport, null);
    assert.equal(reportViewShown(gap), false);
  } finally { missing.restore(); }

  // 纯师傅：服务端只认管家角色，页面不显示数字。
  const worker = await openReportView(env, ids, 'openid-worker');
  assert.equal(worker.data.reportState, 'unknown');
  assert.equal(worker.data.todayReport, null);
  assert.match(worker.data.error, /管家/);
});

test('角色边界：兼任管家可看；负责人、非成员、其他项目管家均不可看', async () => {
  const env = setup(); const ids = await seed(env);
  await publishForTrade(env, ids, 'openid-worker', 'req-report-water', ids.scheduleId, '水电');
  // main 用机器业务日：安排对齐该日，并写入同日的合成水电师傅记录作为「已报」。
  alignSchedulesToRealToday(env);
  addRealTodayRecord(env, ids, { id: 'sr_real_water', trade: '水电' });
  const harness = mainHarness(env);
  const route = routeTodayReport(harness);
  try {
    // 兼任：同一账号既是师傅又被指定为管家。
    const workerNumber = (await env.call('openid-worker', 'requestBindingNumber')).bindingNumber;
    await env.call('openid-owner', 'assignManager',
      { projectId: ids.projectId, bindingNumber: workerNumber });
    const both = await openReportView(env, ids, 'openid-worker');
    assert.equal(both.data.reportState, 'ready', '兼任管家也能取得汇总');
    assert.equal(both.data.todayReport.doneCount, 1);

    // 负责人：只有 admin 身份，不是该项目成员，管家角色不满足。
    const owner = await openReportView(env, ids, 'openid-owner');
    assert.equal(owner.data.reportState, 'unknown');
    assert.equal(owner.data.todayReport, null);
    assert.equal(reportViewShown(owner), false);

    // 非成员：先登记微信身份，再访问该项目。
    await env.call('openid-outsider', 'identify');
    const outsider = await openReportView(env, ids, 'openid-outsider');
    assert.equal(outsider.data.reportState, 'unknown');
    assert.equal(outsider.data.todayReport, null);
    assert.match(outsider.data.error, /不是该项目成员/);

    // 其他项目的管家：在另一项目有管家角色，仍不能取得本项目汇总。
    const other = await env.call('openid-outsider', 'identify');
    env.db.data.projects.p_synthetic_other_project = { _id: 'p_synthetic_other_project',
      name: '另一个虚构项目', scope: 'identity-test', status: 'active' };
    env.db.data.project_members['m_synthetic_other'] = {
      _id: 'm_synthetic_other', projectId: 'p_synthetic_other_project',
      userId: other.userId, status: 'active', roles: ['管家'], trades: [] };
    const foreign = await openReportView(env, ids, 'openid-outsider');
    assert.equal(foreign.data.reportState, 'unknown');
    assert.equal(foreign.data.todayReport, null);
    assert.match(foreign.data.error, /不是该项目成员/);
  } finally { route.restore(); }
});

test('单次查看：重复 onShow 与重复点击不追加请求，后台返回只提示可能过期', async () => {
  const env = setup(); const ids = await seed(env);
  const harness = mainHarness(env);
  const route = routeTodayReport(harness, { hold: true });
  try {
    installSiteProof([ids.projectId]);
    env.setOpenid('openid-manager');
    const page = loadPage('project/project.js');
    page.onLoad({ id: ids.projectId, mode: 'report' });
    page.onShow();
    await wait(20);
    assert.equal(route.stats.sent, 1, '进入时读一次');
    assert.equal(page.data.reportLoading, true);
    // 在途期间的重复 onShow 与重复点击都不追加。
    page.onShow();
    page.viewTodayReport();
    await wait(20);
    assert.equal(route.stats.sent, 1);
    route.release();
    await wait(40);
    assert.equal(page.data.reportState, 'ready');
    assert.equal(page.data.reportStale, false);
    // 从后台返回：不自动补读，只把已有数字标为可能过期。
    page.onShow();
    await wait(20);
    assert.equal(route.stats.sent, 1, '后台返回不自动补读');
    assert.equal(page.data.reportStale, true);
    assert.equal(page.data.reportState, 'ready');
    // 用户再次明确查看才重新鉴权、重新读取。
    page.viewTodayReport();
    await wait(20);
    assert.equal(route.stats.sent, 2);
    route.release();
    await wait(40);
    assert.equal(page.data.reportStale, false);
    assert.equal(page.data.reportState, 'ready');
  } finally { route.restore(); }
});

test('迟到与失权：离页或切项目的旧响应不写页面；入口关闭零调用；失败保持未知', async () => {
  const env = setup(); const ids = await seed(env);
  const harness = mainHarness(env);
  // 客户端在本组第一次加载时捕获入口配置对象；之后再调用 installSiteProof 只替换测试
  // 缓存里的对象，不改变客户端已持有的引用。因此入口关闭子用例固定复用这一个对象。
  installSiteProof([ids.projectId, 'p_synthetic_other_project']);
  const heldProof = entryProof();
  const heldEnabled = heldProof.enabled;
  // 一、离页后迟到响应不写页面。
  let route = routeTodayReport(harness, { hold: true });
  try {
    env.setOpenid('openid-manager');
    const page = loadPage('project/project.js');
    page.onLoad({ id: ids.projectId, mode: 'report' });
    page.onShow(); await wait(20);
    assert.equal(route.stats.sent, 1);
    page.onUnload();
    route.release(); await wait(30);
    assert.equal(page.data.todayReport, null);
    assert.equal(page.data.reportState, 'unknown');
  } finally { route.restore(); }
  // 二、切项目后旧响应不写页面。
  route = routeTodayReport(harness, { hold: true });
  try {
    env.setOpenid('openid-manager');
    const page = loadPage('project/project.js');
    page.onLoad({ id: ids.projectId, mode: 'report' });
    page.onShow(); await wait(20);
    page.projectId = 'p_synthetic_other_project';
    route.release(); await wait(30);
    assert.equal(page.data.reportProject, null);
    assert.equal(page.data.todayReport, null);
  } finally { route.restore(); }
  // 三、入口关闭：本地判拒，零云端调用（导出 main 也不会被触发）。
  route = routeTodayReport(harness);
  heldProof.enabled = false;
  const callsBeforeClosed = harness.calls.length;
  try {
    env.setOpenid('openid-manager');
    const page = loadPage('project/project.js');
    page.onLoad({ id: ids.projectId, mode: 'report' });
    page.onShow(); await wait(60);
    assert.equal(route.stats.sent, 0, '入口关闭时零调用');
    assert.equal(harness.calls.length, callsBeforeClosed, '入口关闭时导出 main 未被触发');
    assert.equal(page.data.reportState, 'unknown');
    assert.equal(page.data.todayReport, null);
    assert.match(page.data.error, /入口/);
  } finally { heldProof.enabled = heldEnabled; route.restore(); }
  // 四、读取失败：保持未知，可再次主动查看。
  route = routeTodayReport(harness, { fail: true });
  try {
    const page = await openReportView(env, ids, 'openid-manager');
    assert.equal(route.stats.sent, 1);
    assert.equal(page.data.reportState, 'unknown');
    assert.equal(page.data.todayReport, null);
    assert.equal(page.data.reportLoading, false);
    assert.match(page.data.error, /云端处理失败|稍后重试/);
  } finally { route.restore(); }
});

test('首页入口：今日工种上报单独捕获点击，只进入只读汇总视图', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const page = loadPage('index/index.js');
  page.onShow();
  assert.equal(page.data.siteRecord.allowed, true);
  const before = env.calls.length;
  // 父卡片的现场记录导航在这一步不得被触发。
  page.openSiteRecordProject = () => { throw new Error('不得触发父卡片导航'); };
  page.openTodayReport({ currentTarget: { dataset: { id: ids.projectId } } });
  const nav = env.ui.filter(item => item.type === 'navigate');
  assert.equal(nav.length, 1);
  assert.equal(nav[0].url, `/pages/project/project?id=${ids.projectId}&mode=report`);
  assert.equal(env.calls.length, before, '首页入口只做本地判断，零业务请求');
  // 模板：按钮单独捕获点击，现场记录卡片仍保留原点击导航。
  const wxml = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/index/index.wxml'), 'utf8');
  assert.ok(wxml.includes('catchtap="openTodayReport"'));
  assert.ok(wxml.includes('bindtap="openSiteRecordProject"'));
  // 入口关闭：不导航、不请求。
  const proof = entryProof();
  const enabled = proof.enabled;
  proof.enabled = false;
  try {
    // 先模拟回到首页：解除上一次导航的交接占用，再验证入口关闭时不导航。
    page.onShow();
    const navBefore = env.ui.filter(item => item.type === 'navigate').length;
    page.openTodayReport({ currentTarget: { dataset: { id: ids.projectId } } });
    assert.equal(env.ui.filter(item => item.type === 'navigate').length, navBefore);
    assert.match(page.data.error, /入口不可用/);
  } finally { proof.enabled = enabled; }
});

// ==================== 第42组：只读汇总五项集中返修 ====================
// 依据 docs/Codex集中复核-管家只读汇总b4ce976-20261122.md 的五项：
// 只读身份不登记、入口复核与后台往返、首页导航交接、异常回包、记录查询限定。

test('只读身份：全新账号首次查看被拒且零写入，原登记业务保留', async t => {
  const env = setup(); const ids = await seed(env);
  const harness = mainHarness(env);
  const route = routeTodayReport(harness);
  try {
    const usersBefore = Object.keys(env.db.data.users).length;
    const auditBefore = Object.keys(env.db.data.audit_events || {}).length;
    const writesBefore = env.db.touched.size;
    const page = await openReportView(env, ids, 'openid-brand-new');
    assert.equal(page.data.reportState, 'unknown');
    assert.equal(page.data.todayReport, null);
    assert.equal(reportViewShown(page), false);
    assert.match(page.data.error, /尚未登记|身份/);
    // 写入前后差异：账号、审计与写入标记数量都应保持不变。
    t.diagnostic(`首次只读：users ${usersBefore}->${Object.keys(env.db.data.users).length}，`
      + `audit_events ${auditBefore}->${Object.keys(env.db.data.audit_events || {}).length}，`
      + `touched ${writesBefore}->${env.db.touched.size}`);
    assert.equal(Object.keys(env.db.data.users).length, usersBefore, '不得新增账号');
    assert.equal(Object.keys(env.db.data.audit_events || {}).length, auditBefore, '不得新增审计');
    assert.equal(env.db.touched.size, writesBefore, '不得有任何事务写');
    // 原登记业务保留：同一微信账号走 identify 仍会登记并写审计。
    const identified = await env.call('openid-brand-new', 'identify');
    assert.ok(identified.userId);
    assert.equal(Object.keys(env.db.data.users).length, usersBefore + 1, 'identify 仍登记');
    assert.equal(Object.keys(env.db.data.audit_events || {}).length, auditBefore + 1, 'identify 仍写审计');
  } finally { route.restore(); }
});

test('入口复核与后台往返：关闭即清空、在途作废、不自动补读、旧回包不覆盖新结果', async () => {
  const env = setup(); const ids = await seed(env);
  alignSchedulesToRealToday(env);
  const harness = mainHarness(env);
  installSiteProof([ids.projectId]);
  const heldProof = entryProof();
  const heldEnabled = heldProof.enabled;

  // 一、入口在等待期间关闭：回写前复核，清空项目名与数字；保持关闭再 onShow 也不复活。
  let route = routeTodayReport(harness, { hold: true });
  try {
    env.setOpenid('openid-manager');
    const page = loadPage('project/project.js');
    page.onLoad({ id: ids.projectId, mode: 'report' });
    page.onShow(); await wait(20);
    assert.equal(route.stats.sent, 1);
    heldProof.enabled = false;
    route.release(); await wait(40);
    assert.equal(page.data.reportState, 'unknown');
    assert.equal(page.data.todayReport, null);
    assert.equal(page.data.reportProject, null, '不显示项目名');
    assert.equal(reportViewShown(page), false);
    assert.match(page.data.error, /入口/);
    const sentBefore = route.stats.sent;
    page.onShow(); await wait(20);
    assert.equal(route.stats.sent, sentBefore, '入口关闭时不补读');
    assert.equal(page.data.todayReport, null);
  } finally { heldProof.enabled = heldEnabled; route.restore(); }

  // 二、后台往返：在途结果作废并解除占用；返回不自动补读；重新查看可发一笔；
  // 先放行新结果、再放行旧回包，旧回包不得覆盖新结果。
  route = routeTodayReport(harness, { hold: true, mutate: (out, index) => {
    if (!out || !out.ok) return out;
    if (index === 1) {
      // 第 1 笔（被打断的旧请求）故意给出与第 2 笔不同的数字，便于识别覆盖。
      out.todayReport = { ...out.todayReport, doneCount: 0, pendingCount: 1,
        trades: out.todayReport.trades.map(row => ({ ...row, state: 'pending' })) };
    } else {
      out.todayReport = { ...out.todayReport, doneCount: 1, pendingCount: 0,
        trades: out.todayReport.trades.map(row => ({ ...row, state: 'updated' })) };
    }
    return out;
  } });
  try {
    env.setOpenid('openid-manager');
    const page = loadPage('project/project.js');
    page.onLoad({ id: ids.projectId, mode: 'report' });
    page.onShow(); await wait(20);
    assert.equal(route.stats.sent, 1);
    assert.equal(page.data.reportLoading, true);
    page.onHide();
    assert.equal(page.data.reportLoading, false, '退后台后解除在途占用');
    page.onShow(); await wait(20);
    assert.equal(route.stats.sent, 1, '返回后不自动补读');
    assert.equal(page.data.reportState, 'unknown');
    page.viewTodayReport(); await wait(20);
    assert.equal(route.stats.sent, 2, '明确重新查看发一笔');
    route.release(1); await wait(40);
    assert.equal(page.data.reportState, 'ready');
    assert.equal(page.data.todayReport.doneCount, 1);
    assert.equal(page.data.reportStale, false);
    route.release(0); await wait(40);
    assert.equal(page.data.reportState, 'ready');
    assert.equal(page.data.todayReport.doneCount, 1, '旧回包不得覆盖新结果');
  } finally { route.restore(); }
});

test('首页导航交接：连点只导航一次，失败可重试，返回首页后可再次查看', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const page = loadPage('index/index.js');
  page.onShow();
  const original = global.wx.navigateTo;
  const navs = [];
  let failNext = false;
  global.wx.navigateTo = args => {
    navs.push(args.url);
    if (failNext === true) {
      failNext = false;
      if (typeof args.fail === 'function') args.fail({ errMsg: 'navigateTo:fail page limit exceeded' });
    }
  };
  const click = () => page.openTodayReport({ currentTarget: { dataset: { id: ids.projectId } } });
  try {
    // 导航交接窗口内连点两次：只有一次导航，也就只有一个目标页与一笔汇总请求。
    click(); click();
    assert.equal(navs.length, 1);
    // 真正跳转后返回首页：onShow 解除占用，可再次查看。
    page.onShow();
    click();
    assert.equal(navs.length, 2);
    // 导航失败：解除占用并提示，重试可再次发起。
    page.onShow();
    failNext = true;
    click();
    assert.equal(navs.length, 3);
    assert.match(page.data.error, /无法打开/);
    click();
    assert.equal(navs.length, 4, '失败后可重试');
  } finally { global.wx.navigateTo = original; }
  // 入口按钮仍单独捕获点击。
  const wxml = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/index/index.wxml'), 'utf8');
  assert.ok(wxml.includes('catchtap="openTodayReport"'));
});

test('异常回包：重复工种与无效业务日期一律 unknown，不显示项目名与数字', async () => {
  const env = setup(); const ids = await seed(env);
  alignSchedulesToRealToday(env);
  const harness = mainHarness(env);
  // 重复工种：两行同一工种，三数在算术上刚好相符，仍不得当作有效汇总。
  let route = routeTodayReport(harness, { mutate: out => {
    if (!out || !out.ok) return out;
    out.todayReport = { date: out.today, dueCount: 2, doneCount: 0, pendingCount: 2,
      trades: [{ trade: '水电', state: 'pending' }, { trade: '水电', state: 'pending' }] };
    return out;
  } });
  try {
    const dup = await openReportView(env, ids, 'openid-manager');
    assert.equal(dup.data.reportState, 'unknown');
    assert.equal(dup.data.todayReport, null);
    assert.equal(dup.data.reportProject, null);
    assert.equal(dup.data.reportDate, '');
    assert.equal(reportViewShown(dup), false);
  } finally { route.restore(); }

  // 无效业务日期：today 与汇总日期同时为空串。
  route = routeTodayReport(harness, { mutate: out => {
    if (!out || !out.ok) return out;
    out.today = '';
    out.todayReport = { date: '', dueCount: 1, doneCount: 0, pendingCount: 1,
      trades: [{ trade: '水电', state: 'pending' }] };
    return out;
  } });
  try {
    const badDay = await openReportView(env, ids, 'openid-manager');
    assert.equal(badDay.data.reportState, 'unknown');
    assert.equal(badDay.data.todayReport, null);
    assert.equal(badDay.data.reportProject, null);
    assert.equal(reportViewShown(badDay), false);
  } finally { route.restore(); }

  // 对照：同一样本的正常回包仍显示 1/0/1。
  route = routeTodayReport(harness);
  try {
    const ok = await openReportView(env, ids, 'openid-manager');
    assert.equal(ok.data.reportState, 'ready');
    assert.equal(ok.data.todayReport.dueCount, 1);
    assert.equal(ok.data.todayReport.pendingCount, 1);
  } finally { route.restore(); }
});

test('记录查询限定项目、当天与师傅：2000 条往日记录仍 1/0/1，超上限仍拒绝', async () => {
  const env = setup(); const ids = await seed(env);
  const tileUser = await addReportWorker(env, ids, 'openid-tile', '泥瓦');
  await addReportSchedule(env, ids, { trade: '泥瓦', workerUserId: tileUser, requestId: 'req-sch-tile' });
  env.db.data.schedules[ids.scheduleId].status = 'cancelled';
  alignSchedulesToRealToday(env);
  if (!env.db.data.site_records) env.db.data.site_records = {};
  for (let i = 0; i < 2000; i += 1) {
    env.db.data.site_records['sr_history_' + i] = { _id: 'sr_history_' + i,
      projectId: ids.projectId, kind: 'worker', date: '2026-01-01',
      publishedAt: `2026-01-01 09:00:${String(i % 60).padStart(2, '0')}`,
      media: [], scheduleSnapshot: { version: 1, trade: '水电' } };
  }
  const harness = mainHarness(env);
  let route = routeTodayReport(harness);
  try {
    const page = await openReportView(env, ids, 'openid-manager');
    assert.equal(page.data.reportState, 'ready', '往日记录不进入当日查询');
    assert.equal(page.data.todayReport.dueCount, 1);
    assert.equal(page.data.todayReport.doneCount, 0);
    assert.equal(page.data.todayReport.pendingCount, 1);
    assert.equal(route.stats.sent, 1, '仍是一笔汇总请求');
  } finally { route.restore(); }

  // 真正超限：当天师傅记录超过有界查询上限时仍报错，不把部分结果当全量。
  for (let i = 0; i < 2001; i += 1) {
    env.db.data.site_records['sr_today_' + i] = { _id: 'sr_today_' + i,
      projectId: ids.projectId, kind: 'worker', date: REAL_TODAY,
      publishedAt: `${REAL_TODAY} 08:${String(i % 60).padStart(2, '0')}:00`,
      media: [], scheduleSnapshot: { version: 1, trade: '水电' } };
  }
  route = routeTodayReport(harness);
  try {
    const page = await openReportView(env, ids, 'openid-manager');
    assert.equal(page.data.reportState, 'unknown');
    assert.equal(page.data.todayReport, null);
    assert.equal(page.data.reportProject, null);
    assert.match(page.data.error, /有界查询上限|DATASET_TOO_LARGE/);
  } finally { route.restore(); }
});

// ==================== 第43组：师傅现场记录跨北京时间零点归属 ====================
// 依据 docs/Codex复核-现场记录跨北京时间零点归属-20261122.md：
// 一次新发布在同一事务尝试内只取一个服务端发布时刻；由其导出的北京时间业务日同时用于
// 最终施工日复核、记录日期与回执日期，并与 publishedAt 一致。
const BEFORE_MIDNIGHT = Date.parse('2026-11-04T15:59:59.999Z'); // 北京时间 11-04 23:59:59.999
const AFTER_MIDNIGHT = Date.parse('2026-11-04T16:00:00.000Z');  // 北京时间 11-05 00:00:00.000
const DAY_BEFORE = '2026-11-04';
const DAY_AFTER = '2026-11-05';
const beijingDayOfMs = ms => new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);

// 可控服务时钟：默认恒定；可设定「前 n 次读零点前、之后读零点后」，用来复现跨零点时序。
function controlledClock(startMs) {
  const state = { ms: startMs, calls: 0, flipAfter: 0, nextMs: startMs };
  return {
    state,
    now: () => {
      state.calls += 1;
      return new Date(state.flipAfter && state.calls > state.flipAfter ? state.nextMs : state.ms);
    },
    reset() { state.calls = 0; },
    set(ms) { state.ms = ms; state.nextMs = ms; state.flipAfter = 0; state.calls = 0; },
    flipAfter(n, ms) { state.flipAfter = n; state.nextMs = ms; state.calls = 0; }
  };
}

function receiptOf(env, requestId) {
  return Object.values(env.db.data.site_record_receipts || {}).find(r => r.requestId === requestId);
}

function publishAudits(env) {
  return Object.values(env.db.data.audit_events || {}).filter(a => a.action === 'publishSiteRecord');
}

test('跨零点正常发布：零点前后各一例，记录、回执、发布时间与管家计数一致', async () => {
  for (const [label, ms, expectedDay] of [['零点前', BEFORE_MIDNIGHT, DAY_BEFORE],
    ['零点后', AFTER_MIDNIGHT, DAY_AFTER]]) {
    const clock = controlledClock(ms);
    const env = setup({ now: clock.now });
    const ids = await seed(env);
    const requestId = 'req-midnight-' + label;
    const assets = await directUpload(env, ids, 'openid-worker', requestId,
      { scheduleId: ids.scheduleId, trade: '水电' });
    clock.reset();
    const result = await directPublish(env, ids, 'openid-worker', requestId, assets);
    const instant = new Date(ms).toISOString();
    assert.equal(result.date, expectedDay, label + '记录日期');
    assert.equal(result.publishedAt, instant, label + '发布时间取同一服务端时刻');
    const record = env.db.data.site_records[result.recordId];
    assert.equal(record.date, expectedDay);
    assert.equal(record.publishedAt, instant);
    const receipt = receiptOf(env, requestId);
    assert.equal(receipt.result.date, expectedDay, label + '回执日期');
    assert.equal(receipt.createdAt, instant, label + '回执时间与发布时间一致');
    // 管家当日计数：同一业务日应报 1、已报 1、待报 0。
    const report = await env.call('openid-manager', 'getTodayTradeReport', { projectId: ids.projectId });
    assert.equal(report.today, expectedDay);
    assert.equal(report.todayReport.dueCount, 1);
    assert.equal(report.todayReport.doneCount, 1);
    assert.equal(report.todayReport.pendingCount, 0);
  }
});

test('跨零点时序一：发布时刻与业务日之间跨零点时，两者仍取同一时刻', async t => {
  // 时钟在前 n 次读取返回零点前、之后返回零点后；覆盖事务外预检、事务内取时刻与写回各阶段，
  // 无论切换点落在哪一步，记录日期都必须等于 publishedAt 的北京时间业务日。
  // 本用例安排覆盖 4—6 日，切换后两天都可施工：六个切换点必须全部发布成功，
  // 任何意外拒绝都直接让用例失败（不允许捕获业务异常后跳过日期断言）。
  const reached = [];
  for (const flipAfter of [1, 2, 3, 4, 6, 9]) {
    const clock = controlledClock(BEFORE_MIDNIGHT);
    const env = setup({ now: clock.now });
    const ids = await seed(env);
    const requestId = 'req-flip-' + flipAfter;
    const assets = await directUpload(env, ids, 'openid-worker', requestId,
      { scheduleId: ids.scheduleId, trade: '水电' });
    clock.flipAfter(flipAfter, AFTER_MIDNIGHT);
    const result = await directPublish(env, ids, 'openid-worker', requestId, assets);
    assert.equal(typeof result.recordId, 'string',
      '切换点 ' + flipAfter + ' 必须发布成功并返回记录编号');
    const publishedMs = Date.parse(result.publishedAt);
    assert.equal(result.date, beijingDayOfMs(publishedMs),
      '记录日期必须等于发布时刻的北京时间业务日（flip ' + flipAfter + '）');
    const record = env.db.data.site_records[result.recordId];
    assert.equal(record.date, result.date);
    assert.equal(record.publishedAt, result.publishedAt);
    const receipt = receiptOf(env, requestId);
    assert.ok(receipt, '切换点 ' + flipAfter + ' 必须留下回执');
    assert.equal(receipt.result.date, result.date, '回执日期与记录一致');
    assert.equal(receipt.createdAt, result.publishedAt);
    reached.push('切换点' + flipAfter + '=' + result.date);
  }
  t.diagnostic('六个切换点均发布成功：' + reached.join('，'));
});

test('跨零点时序二：事务内校验后跨零点，不会写入超期业务日的记录', async () => {
  // 安排 11-04 到期；时钟在发布过程中切到 5 日零点。允许的结果只有两种：
  // 拒绝（零写入）或记录仍属 11-04 且 publishedAt 同为 11-04 23:59:59.999。
  for (const flipAfter of [1, 2, 3, 4, 6, 9]) {
    const clock = controlledClock(BEFORE_MIDNIGHT);
    const env = setup({ now: clock.now });
    const ids = await seed(env);
    env.db.data.schedules[ids.scheduleId].endDate = DAY_BEFORE;
    env.db.data.schedules[ids.scheduleId].expectedDate = DAY_BEFORE;
    const requestId = 'req-expire-' + flipAfter;
    const assets = await directUpload(env, ids, 'openid-worker', requestId,
      { scheduleId: ids.scheduleId, trade: '水电' });
    const epochBefore = env.db.data.projects[ids.projectId].siteRecordEpoch;
    clock.flipAfter(flipAfter, AFTER_MIDNIGHT);
    let result = null;
    try {
      result = await directPublish(env, ids, 'openid-worker', requestId, assets);
    } catch (error) {
      assert.equal(error.code, 'SCHEDULE_NOT_ACTIVE_TODAY', '超期只能按施工日拒绝');
    }
    const records = Object.values(env.db.data.site_records || {})
      .filter(r => r.projectId === ids.projectId);
    assert.equal(records.some(r => r.date === DAY_AFTER), false,
      '不得写入 5 日记录（flip ' + flipAfter + '）');
    if (result) {
      assert.equal(result.date, DAY_BEFORE);
      assert.equal(result.publishedAt, new Date(BEFORE_MIDNIGHT).toISOString());
      assert.equal(env.db.data.site_records[result.recordId].date, DAY_BEFORE);
    } else {
      assert.equal(records.length, 0, '拒绝时不得留下记录');
      assert.equal(env.db.data.projects[ids.projectId].siteRecordEpoch, epochBefore, '拒绝时 epoch 不变');
      assert.equal(receiptOf(env, requestId), undefined, '拒绝时不得留下回执');
    }
  }
});

test('跨零点拒绝无部分写入：超期与休息日均不留记录、回执、绑定、审计或 epoch 变动', async () => {
  // 一、发布日已超出安排期限。上传在零点前完成，发布时刻已到 5 日。
  {
    const clock = controlledClock(BEFORE_MIDNIGHT);
    const env = setup({ now: clock.now });
    const ids = await seed(env);
    env.db.data.schedules[ids.scheduleId].endDate = DAY_BEFORE;
    env.db.data.schedules[ids.scheduleId].expectedDate = DAY_BEFORE;
    const requestId = 'req-reject-expired';
    const assets = await directUpload(env, ids, 'openid-worker', requestId,
      { scheduleId: ids.scheduleId, trade: '水电' });
    const epochBefore = env.db.data.projects[ids.projectId].siteRecordEpoch;
    const auditsBefore = publishAudits(env).length;
    clock.set(AFTER_MIDNIGHT);
    await assert.rejects(directPublish(env, ids, 'openid-worker', requestId, assets),
      { code: 'SCHEDULE_NOT_ACTIVE_TODAY' });
    assert.equal(Object.keys(env.db.data.site_records || {}).length, 0, '零记录');
    assert.equal(Object.keys(env.db.data.site_record_receipts || {}).length, 0, '零回执');
    assert.equal(publishAudits(env).length, auditsBefore, '无发布审计');
    assert.equal(env.db.data.projects[ids.projectId].siteRecordEpoch, epochBefore, 'epoch 不变');
    const bound = Object.values(env.db.data.media_assets || {})
      .filter(a => assets.some(x => x.uploadId === a._id) && a.recordId);
    assert.equal(bound.length, 0, '影像未绑定记录');
  }
  // 二、发布日属于休息日。上传在零点前的 4 日完成，发布时刻已到 5 日。
  {
    const clock = controlledClock(BEFORE_MIDNIGHT);
    const env = setup({ now: clock.now });
    const ids = await seed(env);
    env.db.data.schedules[ids.scheduleId].restDays = [DAY_AFTER];
    const requestId = 'req-reject-rest';
    const assets = await directUpload(env, ids, 'openid-worker', requestId,
      { scheduleId: ids.scheduleId, trade: '水电' });
    const epochBefore = env.db.data.projects[ids.projectId].siteRecordEpoch;
    const auditsBefore = publishAudits(env).length;
    clock.set(AFTER_MIDNIGHT);
    await assert.rejects(directPublish(env, ids, 'openid-worker', requestId, assets),
      { code: 'SCHEDULE_NOT_ACTIVE_TODAY' });
    assert.equal(Object.keys(env.db.data.site_records || {}).length, 0);
    assert.equal(Object.keys(env.db.data.site_record_receipts || {}).length, 0);
    assert.equal(publishAudits(env).length, auditsBefore);
    assert.equal(env.db.data.projects[ids.projectId].siteRecordEpoch, epochBefore);
  }
});

test('隔日仍按原编号恢复已成功的发布，不重复写入', async () => {
  const clock = controlledClock(BEFORE_MIDNIGHT);
  const env = setup({ now: clock.now });
  const ids = await seed(env);
  const requestId = 'req-recover-nextday';
  const assets = await directUpload(env, ids, 'openid-worker', requestId,
    { scheduleId: ids.scheduleId, trade: '水电' });
  clock.reset();
  const first = await directPublish(env, ids, 'openid-worker', requestId, assets);
  assert.equal(first.date, DAY_BEFORE);
  const receipt = receiptOf(env, requestId);
  const recordsBefore = Object.keys(env.db.data.site_records).length;
  const receiptsBefore = Object.keys(env.db.data.site_record_receipts).length;
  const epochBefore = env.db.data.projects[ids.projectId].siteRecordEpoch;

  // 次日再发同一编号与同一负载：只读恢复原结果，不新增记录/回执，不推进 epoch。
  clock.set(AFTER_MIDNIGHT);
  const again = await directPublish(env, ids, 'openid-worker', requestId, assets);
  assert.equal(again.recordId, first.recordId);
  assert.equal(again.date, DAY_BEFORE, '恢复仍返回原日期');
  assert.equal(again.recovered, true);
  assert.equal(again.readOnly, true);
  assert.equal(Object.keys(env.db.data.site_records).length, recordsBefore, '不重复发布');
  assert.equal(Object.keys(env.db.data.site_record_receipts).length, receiptsBefore);
  assert.equal(env.db.data.projects[ids.projectId].siteRecordEpoch, epochBefore);
  assert.equal(receiptOf(env, requestId).createdAt, receipt.createdAt, '回执时间不变');
});

// ==================== 第44组：管家现场巡检原生发布与成员查看 ====================
// 依据 docs/CodeBuddy任务-管家现场巡检原生发布与成员查看-20261122.md 与业务规则第 4 节：
// 管家从项目现场记录区发起巡检，选择阶段／工种、位置并填写说明，走同一拍摄与提交链路；
// 巡检不替代师傅当天施工记录，也不把该工种标记为已更新。

const INSPECTION_STAGE = '水电隐蔽工程';
const INSPECTION_TRADE = '水电';

async function openInspectionPage(env, ids, openid) {
  installSiteProof([ids.projectId]);
  env.setOpenid(openid);
  const page = loadPage('record/record.js');
  page.onLoad({ projectId: ids.projectId, mode: 'site', inspection: '1' });
  await wait();
  return page;
}

async function inspectionUpload(env, ids, who, requestId, options = {}) {
  const { stage = INSPECTION_STAGE, trade = INSPECTION_TRADE, type = 'image', count = 3,
    skipConfirm = false } = options;
  const binding = { mode: 'inspection', stage, trade };
  env.setOpenid(who);
  const assets = [];
  for (let i = 0; i < count; i += 1) {
    const declared = declaredFor(type);
    const prepared = await env.call(who, 'prepareSiteMediaUpload',
      { projectId: ids.projectId, requestId, declared, ...binding });
    const stored = await env.storage.upload({ cloudPath: prepared.cloudPath,
      filePath: `synthetic-${requestId}-${i}`, openid: who, declared });
    if (!skipConfirm) {
      await env.call(who, 'confirmSiteMediaUpload', { projectId: ids.projectId, requestId,
        uploadId: prepared.uploadId, fileID: stored.fileID, ...binding });
    }
    assets.push({ uploadId: prepared.uploadId, cloudPath: prepared.cloudPath,
      fileID: stored.fileID, declared });
  }
  return assets;
}

async function inspectionPublish(env, ids, who, requestId, assets, overrides = {}) {
  return env.call(who, 'publishSiteRecord', {
    projectId: ids.projectId, requestId, mode: 'inspection',
    stage: INSPECTION_STAGE, trade: INSPECTION_TRADE,
    location: '厨房', note: '虚构测试：管家巡检说明',
    media: assets.map(item => ({ uploadId: item.uploadId, fileID: item.fileID, declared: item.declared })),
    ...overrides
  });
}

async function assignManager(env, ids, openid) {
  const number = await env.call(openid, 'requestBindingNumber');
  await env.call('openid-owner', 'assignManager',
    { projectId: ids.projectId, bindingNumber: number.bindingNumber });
}

test('巡检正向：管家页面发布→成员列表识别并查看授权影像→工种仍待报→师傅另发才已报', async () => {
  const env = setup(); const ids = await seed(env); installSiteProof([ids.projectId]);
  const page = await openInspectionPage(env, ids, 'openid-manager');
  assert.equal(page.data.inspectionMode, true);
  assert.equal(page.data.error, '');
  assert.deepEqual(page.data.inspectionStages.slice(0, 2), ['拆改', '砌墙']);
  page.setData({ inspectionStage: INSPECTION_STAGE, inspectionTrade: INSPECTION_TRADE });
  await fillAndCapture(page, 'image', 3);
  await page.submit();
  await wait(80);
  assert.equal(page.completed, true, '管家巡检经页面发布成功');
  const record = Object.values(env.db.data.site_records).find(item => item.kind === 'inspection');
  assert.ok(record, '写入巡检记录');
  assert.equal(record.actorRole, '管家');
  assert.equal(record.kind, 'inspection');
  assert.equal(record.location, '厨房、客卫');
  assert.equal(record.note, '虚构测试：今日现场进展说明');
  assert.equal(record.scheduleSnapshot.mode, 'inspection');
  assert.equal(record.scheduleSnapshot.stage, INSPECTION_STAGE);
  assert.equal(record.scheduleSnapshot.trade, INSPECTION_TRADE);
  assert.equal(record.scheduleSnapshot.workerUserId, undefined, '巡检不冒用师傅安排');
  assert.equal(record.media.length, 3);
  assert.equal(Object.values(env.db.data.audit_events).filter(a => a.action === 'publishSiteInspection').length, 1);
  assert.equal(Object.values(env.db.data.audit_events).filter(a => a.action === 'publishSiteRecord').length, 0,
    '巡检不写成师傅发布审计');
  // 巡检后该工种仍待报。
  const afterInspection = await env.call('openid-manager', 'getTodayTradeReport', { projectId: ids.projectId });
  assert.equal(afterInspection.todayReport.dueCount, 1);
  assert.equal(afterInspection.todayReport.doneCount, 0, '巡检不计入师傅当日已报');
  assert.equal(afterInspection.todayReport.pendingCount, 1);
  assert.deepEqual(afterInspection.todayReport.trades, [{ trade: '水电', state: 'pending' }]);

  // 另一名同项目成员从项目页看到巡检并打开授权影像。
  env.setOpenid('openid-worker');
  const viewer = loadPage('project/project.js');
  viewer.onLoad({ id: ids.projectId, mode: 'site' });
  viewer.onShow(); await wait(60);
  assert.equal(viewer.data.siteRecords.length, 1);
  assert.equal(viewer.data.siteRecords[0].kind, 'inspection');
  assert.equal(viewer.data.siteRecords[0].actorRole, '管家');
  assert.equal(viewer.data.siteRecords[0].scheduleSnapshot.trade, INSPECTION_TRADE);
  await viewer.loadMedia(mediaEvent(record._id));
  await wait(40);
  assert.equal(viewer.data.siteRecords[0].mediaRows.length, 3, '成员可逐次授权查看巡检影像');

  // 师傅另发日常记录后才变为已报。
  await publishForTrade(env, ids, 'openid-worker', 'req-after-inspection', ids.scheduleId, '水电');
  const afterWorker = await env.call('openid-manager', 'getTodayTradeReport', { projectId: ids.projectId });
  assert.equal(afterWorker.todayReport.doneCount, 1, '师傅日常记录才计入已报');
  assert.equal(afterWorker.todayReport.pendingCount, 0);
  assert.equal(Object.values(env.db.data.site_records).filter(r => r.kind === 'inspection').length, 1);
  assert.equal(Object.values(env.db.data.site_records).filter(r => r.kind === 'worker').length, 1);
});

test('巡检视频：一段现场视频即可发布，影像类别按视频记录', async () => {
  const env = setup(); const ids = await seed(env);
  const assets = await inspectionUpload(env, ids, 'openid-manager', 'req-insp-video',
    { type: 'video', count: 1 });
  const result = await inspectionPublish(env, ids, 'openid-manager', 'req-insp-video', assets);
  assert.equal(result.kind, 'inspection');
  const record = env.db.data.site_records[result.recordId];
  assert.equal(record.media.length, 1);
  assert.equal(record.media[0].mediaType, 'video');
  assert.equal(record.date, TODAY);
  assert.match(record.media[0].watermarkText, /录制时间/);
});

test('巡检影像不足：两张照片被拒绝且零记录、零回执', async () => {
  const env = setup(); const ids = await seed(env);
  const page = await openInspectionPage(env, ids, 'openid-manager');
  page.setData({ inspectionStage: INSPECTION_STAGE, inspectionTrade: INSPECTION_TRADE });
  await fillAndCapture(page, 'image', 2);
  const before = env.calls.length;
  await page.submit();
  await wait(40);
  assert.equal(page.completed, false);
  assert.match(page.data.submitError, /照片|视频/);
  assert.equal(env.calls.length, before, '影像不足时不发任何云端请求');
  assert.equal(Object.keys(env.db.data.site_records || {}).length, 0);
  assert.equal(Object.keys(env.db.data.site_record_receipts || {}).length, 0);
});

test('巡检重复提交：同编号同负载只读恢复原记录，不重复发布', async () => {
  const env = setup(); const ids = await seed(env);
  const assets = await inspectionUpload(env, ids, 'openid-manager', 'req-insp-replay');
  const first = await inspectionPublish(env, ids, 'openid-manager', 'req-insp-replay', assets);
  const recordsBefore = Object.keys(env.db.data.site_records).length;
  const receiptsBefore = Object.keys(env.db.data.site_record_receipts).length;
  const again = await inspectionPublish(env, ids, 'openid-manager', 'req-insp-replay', assets);
  assert.equal(again.recordId, first.recordId);
  assert.equal(again.kind, 'inspection');
  assert.equal(again.recovered, true);
  assert.equal(again.readOnly, true);
  assert.equal(Object.keys(env.db.data.site_records).length, recordsBefore);
  assert.equal(Object.keys(env.db.data.site_record_receipts).length, receiptsBefore);
});

test('巡检失败恢复：未固化完成时拒绝且零写入，补确认后同编号发布成功', async () => {
  const env = setup(); const ids = await seed(env);
  const assets = await inspectionUpload(env, ids, 'openid-manager', 'req-insp-recover',
    { skipConfirm: true });
  const epochBefore = env.db.data.projects[ids.projectId].siteRecordEpoch;
  await assert.rejects(inspectionPublish(env, ids, 'openid-manager', 'req-insp-recover', assets),
    { code: 'MEDIA_NOT_CONFIRMED' });
  assert.equal(Object.keys(env.db.data.site_records || {}).length, 0);
  assert.equal(env.db.data.projects[ids.projectId].siteRecordEpoch, epochBefore);
  // 补齐确认后用同一编号与同一负载重试。
  env.setOpenid('openid-manager');
  for (const asset of assets) {
    await env.call('openid-manager', 'confirmSiteMediaUpload', { projectId: ids.projectId,
      requestId: 'req-insp-recover', uploadId: asset.uploadId, fileID: asset.fileID,
      mode: 'inspection', stage: INSPECTION_STAGE, trade: INSPECTION_TRADE });
  }
  const result = await inspectionPublish(env, ids, 'openid-manager', 'req-insp-recover', assets);
  assert.equal(result.kind, 'inspection');
  assert.equal(Object.keys(env.db.data.site_records).length, 1);
  assert.equal(env.db.data.site_records[result.recordId].media.length, 3);
});

test('兼任管家：同一账号分别发布巡检与日常记录，角色与类别各自正确', async () => {
  const env = setup(); const ids = await seed(env);
  await assignManager(env, ids, 'openid-worker');
  // 巡检：管家身份。
  const assets = await inspectionUpload(env, ids, 'openid-worker', 'req-dual-inspection');
  const inspection = await inspectionPublish(env, ids, 'openid-worker', 'req-dual-inspection', assets);
  assert.equal(inspection.kind, 'inspection');
  assert.equal(env.db.data.site_records[inspection.recordId].actorRole, '管家');
  assert.equal(env.db.data.site_records[inspection.recordId].authorUserId,
    (await env.call('openid-worker', 'identify')).userId);
  // 日常记录：师傅身份。
  const daily = await publishForTrade(env, ids, 'openid-worker', 'req-dual-worker', ids.scheduleId, '水电');
  assert.equal(env.db.data.site_records[daily.recordId].kind, 'worker');
  assert.equal(env.db.data.site_records[daily.recordId].actorRole, '师傅');
  assert.equal(Object.values(env.db.data.site_records).length, 2);
  // 兼任账号在项目页同时看到巡检入口与师傅发布按钮。
  installSiteProof([ids.projectId]);
  env.setOpenid('openid-worker');
  const page = loadPage('project/project.js');
  page.onLoad({ id: ids.projectId, mode: 'site' });
  page.onShow(); await wait(60);
  assert.equal(page.data.isWorker, true);
  assert.equal(page.data.inspectionAllowed, true);
  assert.equal(page.data.roleText, '师傅 · 管家');
  const wxml = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/project/project.wxml'), 'utf8');
  assert.ok(wxml.includes('bindtap="publishInspection"'), '巡检入口独立按钮');
  assert.ok(wxml.includes('管家现场巡检'), '列表可识别巡检类别');
});

test('巡检越权：纯师傅、非成员、跨项目均被拒绝且零写入', async () => {
  const env = setup(); const ids = await seed(env);
  // 纯师傅（未兼任管家）：准备上传即被拒绝。
  const before = env.calls.length;
  await assert.rejects(inspectionUpload(env, ids, 'openid-worker', 'req-insp-worker'),
    { code: 'NO_ACCESS' });
  assert.equal(env.calls.slice(before).every(row => row.data.action === 'prepareSiteMediaUpload'), true);
  assert.equal(Object.keys(env.db.data.site_records || {}).length, 0);
  assert.equal(Object.values(env.db.data.media_assets || {}).length, 0, '越权时不产生上传意图');
  // 非本项目成员。
  const outsider = await env.call('openid-outsider', 'identify');
  assert.ok(outsider.userId);
  await assert.rejects(env.call('openid-outsider', 'publishSiteRecord', {
    projectId: ids.projectId, requestId: 'req-insp-outsider', mode: 'inspection',
    stage: INSPECTION_STAGE, trade: INSPECTION_TRADE, location: '厨房', note: '越权',
    media: [{ uploadId: 'mu_x', fileID: 'cloud://x', declared: declaredFor('image') }]
  }), { code: 'NO_ACCESS' });
  // 管家访问其他项目（不是该项目成员）。
  await assert.rejects(env.call('openid-manager', 'publishSiteRecord', {
    projectId: 'p_synthetic_other_project', requestId: 'req-insp-cross', mode: 'inspection',
    stage: INSPECTION_STAGE, trade: INSPECTION_TRADE, location: '厨房', note: '跨项目',
    media: [{ uploadId: 'mu_y', fileID: 'cloud://y', declared: declaredFor('image') }]
  }), { code: 'NO_ACCESS' });
  assert.equal(Object.keys(env.db.data.site_records || {}).length, 0);
});

test('巡检停写：项目维护状态下准备与发布均按原门槛拒绝，零记录', async () => {
  const env = setup(); const ids = await seed(env);
  const assets = await inspectionUpload(env, ids, 'openid-manager', 'req-insp-stop', { count: 3 });
  env.db.data.projects[ids.projectId].siteRecordWriteMode = 'maintenance';
  const epochBefore = env.db.data.projects[ids.projectId].siteRecordEpoch;
  await assert.rejects(inspectionPublish(env, ids, 'openid-manager', 'req-insp-stop', assets),
    { code: 'SITE_RECORD_NOT_WRITABLE' });
  assert.equal(Object.keys(env.db.data.site_records || {}).length, 0);
  assert.equal(env.db.data.projects[ids.projectId].siteRecordEpoch, epochBefore);
  // 新准备上传同样被停写拦住，不产生新意图。
  const intentsBefore = Object.values(env.db.data.media_assets || {}).length;
  await assert.rejects(inspectionUpload(env, ids, 'openid-manager', 'req-insp-stop2'),
    { code: 'SITE_RECORD_NOT_WRITABLE' });
  assert.equal(Object.values(env.db.data.media_assets || {}).length, intentsBefore);
});

// ==================== 第45组：巡检复核三项返修 ====================
// 依据 docs/Codex集中复核-管家现场巡检62894ab-20261122.md：
// ① 已发布草稿应允许兼任账号以新编号开始另一类；② 写共享草稿槽前按最新磁盘状态保护另一类草稿；
// ③ 复用/恢复已确认或冻结结果前先核对本次声明的绑定字段。

async function openSiteProjectAs(env, ids, openid) {
  installSiteProof([ids.projectId]);
  env.setOpenid(openid);
  const page = loadPage('project/project.js');
  page.onLoad({ id: ids.projectId, mode: 'site' });
  page.onShow(); await wait(60);
  return page;
}

function lastNavigateOptions(env) {
  const navs = env.ui.filter(item => item.type === 'navigate');
  assert.ok(navs.length, '前置：应已发生一次导航');
  const url = navs[navs.length - 1].url || '';
  const query = url.split('?')[1] || '';
  const options = {};
  for (const part of query.split('&')) {
    if (!part) continue;
    const [key, value] = part.split('=');
    options[key] = decodeURIComponent(value || '');
  }
  return options;
}

async function recordPageFrom(options) {
  const page = loadPage('record/record.js');
  page.onLoad(options);
  await wait();
  return page;
}

test('兼任双向：师傅发完再发巡检、巡检发完再发师傅记录，均以新编号成功', async () => {
  // 方向一：师傅日常记录 → 巡检。
  {
    const env = setup(); const ids = await seed(env);
    await assignManager(env, ids, 'openid-worker');
    const project = await openSiteProjectAs(env, ids, 'openid-worker');
    assert.equal(project.data.isWorker, true);
    assert.equal(project.data.inspectionAllowed, true);
    // 项目页第一个入口：发布今日现场记录。
    project.publish();
    const workerPage = await recordPageFrom(lastNavigateOptions(env));
    await fillAndCapture(workerPage, 'image', 3);
    await workerPage.submit(); await wait(80);
    assert.equal(workerPage.completed, true, '师傅侧先发布成功');
    // 项目页第二个入口：发布现场巡检。
    project.publishInspection();
    const inspectionPage = await recordPageFrom(lastNavigateOptions(env));
    assert.equal(inspectionPage.data.inspectionMode, true);
    inspectionPage.setData({ inspectionStage: INSPECTION_STAGE, inspectionTrade: INSPECTION_TRADE });
    await fillAndCapture(inspectionPage, 'image', 3);
    await inspectionPage.submit(); await wait(80);
    assert.equal(inspectionPage.completed, true, '已发布草稿不阻挡另一类新编号');
    assert.doesNotMatch(inspectionPage.data.submitError, /另一入口/);
    const records = Object.values(env.db.data.site_records);
    assert.equal(records.length, 2);
    const worker = records.find(item => item.kind === 'worker');
    const inspection = records.find(item => item.kind === 'inspection');
    assert.equal(worker.actorRole, '师傅');
    assert.equal(inspection.actorRole, '管家');
    assert.notEqual(worker.requestId, inspection.requestId, '两条记录使用不同编号');
    assert.equal(Object.keys(env.db.data.site_record_receipts).length, 2, '两条回执各自正确');
    assert.equal(Object.values(env.db.data.site_record_receipts)
      .filter(r => r.result.kind === 'inspection').length, 1);
  }
  // 方向二：巡检 → 师傅日常记录。
  {
    const env = setup(); const ids = await seed(env);
    await assignManager(env, ids, 'openid-worker');
    const project = await openSiteProjectAs(env, ids, 'openid-worker');
    project.publishInspection();
    const inspectionPage = await recordPageFrom(lastNavigateOptions(env));
    inspectionPage.setData({ inspectionStage: INSPECTION_STAGE, inspectionTrade: INSPECTION_TRADE });
    await fillAndCapture(inspectionPage, 'image', 3);
    await inspectionPage.submit(); await wait(80);
    assert.equal(inspectionPage.completed, true);
    project.publish();
    const workerPage = await recordPageFrom(lastNavigateOptions(env));
    await fillAndCapture(workerPage, 'image', 3);
    await workerPage.submit(); await wait(80);
    assert.equal(workerPage.completed, true, '已发布巡检不阻挡师傅记录');
    const records = Object.values(env.db.data.site_records);
    assert.equal(records.length, 2);
    assert.equal(records.filter(item => item.kind === 'inspection').length, 1);
    assert.equal(records.filter(item => item.kind === 'worker').length, 1);
    assert.notEqual(records[0].requestId, records[1].requestId);
  }
});

test('草稿跨类别守卫：另一类失败草稿在写入前被拦住，零业务调用且原草稿保留', async () => {
  // 方向一：师傅失败草稿已落盘，先前打开的巡检页提交必须停止。
  {
    const env = setup(); const ids = await seed(env);
    await assignManager(env, ids, 'openid-worker');
    const project = await openSiteProjectAs(env, ids, 'openid-worker');
    // 两个页面都在槽为空时打开。
    project.publish();
    const workerPage = await recordPageFrom(lastNavigateOptions(env));
    project.publishInspection();
    const inspectionPage = await recordPageFrom(lastNavigateOptions(env));
    await fillAndCapture(workerPage, 'image', 3);
    env.db.data.projects[ids.projectId].siteRecordWriteMode = 'maintenance';
    await workerPage.submit(); await wait(60);
    assert.equal(workerPage.completed, false);
    const draftMod = require('../miniprogram/utils/site-record-draft');
    const failed = draftMod.read();
    assert.equal(failed.state, 'ok');
    assert.equal(failed.record.state, 'failed', '前置：师傅侧留下失败草稿');
    const failedId = failed.record.requestId;
    const failedMedia = failed.record.media.length;
    env.db.data.projects[ids.projectId].siteRecordWriteMode = 'ready';
    await fillAndCapture(inspectionPage, 'image', 3);
    const callsBefore = env.calls.length;
    await inspectionPage.submit(); await wait(60);
    assert.equal(inspectionPage.completed, false);
    assert.match(inspectionPage.data.submitError, /另一类记录/);
    assert.equal(env.calls.length, callsBefore, '跨类别覆盖前停止，零业务调用');
    const after = draftMod.read();
    assert.equal(after.record.requestId, failedId, '原编号保留');
    assert.equal(after.record.state, 'failed');
    assert.equal(after.record.media.length, failedMedia, '原影像条目保留');
    // 原失败草稿仍可从对应入口继续并发布。
    const resume = await recordPageFrom({ projectId: ids.projectId, mode: 'site' });
    assert.equal(resume.data.media.length, failedMedia);
    resume.setData({ location: '厨房' });
    await resume.submit(); await wait(80);
    assert.equal(resume.completed, true, '保留的失败草稿可继续发布');
    assert.equal(Object.values(env.db.data.site_records).length, 1);
  }
  // 方向二：巡检失败草稿已落盘，师傅页提交必须停止。
  {
    const env = setup(); const ids = await seed(env);
    await assignManager(env, ids, 'openid-worker');
    const project = await openSiteProjectAs(env, ids, 'openid-worker');
    project.publishInspection();
    const inspectionPage = await recordPageFrom(lastNavigateOptions(env));
    project.publish();
    const workerPage = await recordPageFrom(lastNavigateOptions(env));
    inspectionPage.setData({ inspectionStage: INSPECTION_STAGE, inspectionTrade: INSPECTION_TRADE });
    await fillAndCapture(inspectionPage, 'image', 3);
    env.db.data.projects[ids.projectId].siteRecordWriteMode = 'maintenance';
    await inspectionPage.submit(); await wait(60);
    const draftMod = require('../miniprogram/utils/site-record-draft');
    assert.equal(draftMod.read().record.state, 'failed');
    env.db.data.projects[ids.projectId].siteRecordWriteMode = 'ready';
    await fillAndCapture(workerPage, 'image', 3);
    const callsBefore = env.calls.length;
    await workerPage.submit(); await wait(60);
    assert.equal(workerPage.completed, false);
    assert.match(workerPage.data.submitError, /另一类记录/);
    assert.equal(env.calls.length, callsBefore);
    assert.equal(draftMod.read().record.mode, 'inspection', '巡检原草稿仍在活动槽');
  }
});

test('草稿跨类别守卫：发送未决的另一类草稿同样不可覆盖', async () => {
  const env = setup(); const ids = await seed(env);
  await assignManager(env, ids, 'openid-worker');
  const project = await openSiteProjectAs(env, ids, 'openid-worker');
  // 师傅页在槽为空时打开；未决巡检草稿在它打开之后才落盘。
  project.publish();
  const workerPage = await recordPageFrom(lastNavigateOptions(env));
  const draftMod = require('../miniprogram/utils/site-record-draft');
  const requestId = 'req-insp-unknown-1';
  const payload = { requestId, mode: 'inspection', stage: INSPECTION_STAGE, trade: INSPECTION_TRADE,
    location: '厨房', note: '未决巡检', media: [{ uploadId: 'mu_unknown', fileID: 'cloud://unknown',
      declared: declaredFor('image') }] };
  const saved = draftMod.save({
    schema: draftMod.SCHEMA, envId: workerPage.trusted.envId,
    userId: workerPage.trusted.userId, projectId: ids.projectId, requestId,
    mode: 'inspection', stage: INSPECTION_STAGE, trade: INSPECTION_TRADE,
    location: '厨房', note: '未决巡检',
    media: [{ id: 'm1', mediaType: 'image', source: 'camera', path: '/tmp/a.jpg',
      capturedAt: `${TODAY} 09:30:00`, declared: declaredFor('image') }],
    uploads: [], state: 'uploading',
    createdAt: `${TODAY} 09:30:00`, updatedAt: `${TODAY} 09:30:00`
  }, draftMod.newLiveToken());
  assert.ok(saved);
  assert.equal(draftMod.finish(requestId, { state: 'unknown', publishSent: true,
    publishPayload: payload }), true, '前置：制造发送未决草稿');
  assert.equal(draftMod.read().record.state, 'unknown');
  await fillAndCapture(workerPage, 'image', 3);
  const callsBefore = env.calls.length;
  await workerPage.submit(); await wait(60);
  assert.equal(workerPage.completed, false);
  assert.match(workerPage.data.submitError, /另一类记录/);
  assert.equal(env.calls.length, callsBefore, '未决草稿不被覆盖，零业务调用');
  assert.equal(draftMod.read().record.requestId, requestId);
  assert.equal(draftMod.read().record.state, 'unknown');
});

test('媒体确认绑定：复用已确认或恢复冻结结果前先核对声明的阶段与工种', async () => {
  const env = setup(); const ids = await seed(env);
  // 巡检视频：初始确认、重复确认与最终发布的结论一致。
  const assets = await inspectionUpload(env, ids, 'openid-manager', 'req-confirm-bind',
    { type: 'video', count: 1, skipConfirm: true });
  const asset = assets[0];
  const confirm = stage => env.call('openid-manager', 'confirmSiteMediaUpload', {
    projectId: ids.projectId, requestId: 'req-confirm-bind', uploadId: asset.uploadId,
    fileID: asset.fileID, mode: 'inspection', stage, trade: INSPECTION_TRADE });
  await assert.rejects(confirm('木工施工'), { code: 'MEDIA_INTENT_BINDING_MISMATCH' });
  const first = await confirm(INSPECTION_STAGE);
  assert.equal(first.status, 'confirmed');
  // 已确认后再带另一阶段确认：不得返回已确认。
  await assert.rejects(confirm('木工施工'), { code: 'MEDIA_INTENT_BINDING_MISMATCH' });
  const again = await confirm(INSPECTION_STAGE);
  assert.equal(again.status, 'confirmed');
  assert.equal(again.reused, true);
  // 停写后用正确原意图核对既有结果仍然可用。
  env.db.data.projects[ids.projectId].siteRecordWriteMode = 'maintenance';
  const stopped = await confirm(INSPECTION_STAGE);
  assert.equal(stopped.status, 'confirmed');
  assert.equal(stopped.reused, true);
  env.db.data.projects[ids.projectId].siteRecordWriteMode = 'ready';
  // 按原编号查结果的接口契约不变。
  const result = await env.call('openid-manager', 'getSiteMediaUploadResult',
    { projectId: ids.projectId, requestId: 'req-confirm-bind', uploadId: asset.uploadId });
  assert.equal(result.found, true);
  assert.equal(result.state, 'confirmed');
  assert.equal(result.readOnly, true);
  // 最终发布：错阶段拒绝，正确阶段成功。
  await assert.rejects(inspectionPublish(env, ids, 'openid-manager', 'req-confirm-bind', assets,
    { stage: '木工施工' }), { code: 'MEDIA_INTENT_BINDING_MISMATCH' });
  const published = await inspectionPublish(env, ids, 'openid-manager', 'req-confirm-bind', assets);
  assert.equal(published.kind, 'inspection');
  assert.equal(Object.values(env.db.data.site_records).length, 1);

  // 师傅侧同样先核对绑定再复用：确认成水电后再带木工被拒。
  const workerAssets = await directUpload(env, ids, 'openid-worker', 'req-confirm-worker',
    { skipConfirm: true });
  const workerConfirm = trade => env.call('openid-worker', 'confirmSiteMediaUpload', {
    projectId: ids.projectId, requestId: 'req-confirm-worker',
    uploadId: workerAssets[0].uploadId, fileID: workerAssets[0].fileID,
    scheduleId: ids.scheduleId, scheduleVersion: 1, trade });
  const ok = await workerConfirm('水电');
  assert.equal(ok.status, 'confirmed');
  await assert.rejects(workerConfirm('木工'), { code: 'MEDIA_INTENT_BINDING_MISMATCH' });
});

// ==================== 第46组：师傅确认的工种省略兼容 ====================
// 原接口要求安排编号与版本，工种可省略；省略时工种依据取已保存意图（来自服务端安排）。
// 通过独立 siteMedia 处理入口验证，巡检仍严格核对类别／阶段／工种。

test('师傅确认兼容：省略工种可首次确认，停写后可复用，显式错工种／编号／版本仍拒绝', async () => {
  const env = setup(); const ids = await seed(env);
  env.setOpenid('openid-worker');
  const declared = declaredFor('image');
  // 旧格式准备：只传安排编号与版本，不传工种。
  const prepared = await env.call('openid-worker', 'prepareSiteMediaUpload', {
    projectId: ids.projectId, requestId: 'req-old-format', declared,
    scheduleId: ids.scheduleId, scheduleVersion: 1
  });
  const stored = await env.storage.upload({ cloudPath: prepared.cloudPath,
    filePath: 'synthetic-old-format', openid: 'openid-worker', declared });
  const asset = env.db.data.media_assets[prepared.uploadId];
  assert.equal(asset.trade, '水电', '工种取自服务端安排并写入意图');

  const confirm = body => env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
    projectId: ids.projectId, requestId: 'req-old-format', uploadId: prepared.uploadId,
    fileID: stored.fileID, scheduleId: ids.scheduleId, scheduleVersion: 1, ...body });

  // 1）省略工种，首次确认成功。
  const first = await confirm({});
  assert.equal(first.ok, true, first.message || '省略工种的确认应成功');
  assert.equal(first.status, 'confirmed');
  const attemptId = env.db.data.media_assets[prepared.uploadId].attemptId;
  assert.ok(attemptId, '正式固化尝试已记录');
  const uploadCalls = env.storage.uploadCalls.length;

  // 2）停写后同一格式可复用已确认结果，不新增正式影像写入。
  env.db.data.projects[ids.projectId].siteRecordWriteMode = 'maintenance';
  const assetBefore = JSON.parse(JSON.stringify(env.db.data.media_assets[prepared.uploadId]));
  const reused = await confirm({});
  assert.equal(reused.ok, true, reused.message || '停写后应可只读复用');
  assert.equal(reused.status, 'confirmed');
  assert.equal(reused.reused, true);
  assert.equal(reused.dbPatched, false, '复用不写库');
  assert.deepEqual(env.db.data.media_assets[prepared.uploadId], assetBefore, '资产事实未变');
  assert.equal(env.storage.uploadCalls.length, uploadCalls, '无新增上传/正式写入');
  env.db.data.projects[ids.projectId].siteRecordWriteMode = 'ready';

  // 3）显式传错工种、安排编号或版本仍拒绝。
  const wrongTrade = await confirm({ trade: '木工' });
  assert.equal(wrongTrade.ok, false);
  assert.equal(wrongTrade.code, 'MEDIA_INTENT_BINDING_MISMATCH');
  const wrongVersion = await confirm({ scheduleVersion: 2 });
  assert.equal(wrongVersion.ok, false);
  assert.equal(wrongVersion.code, 'MEDIA_INTENT_BINDING_MISMATCH');
  const wrongSchedule = await confirm({ scheduleId: 's_other_synthetic' });
  assert.equal(wrongSchedule.ok, false);
  assert.equal(wrongSchedule.code, 'MEDIA_INTENT_BINDING_MISMATCH');
  // 正确格式仍返回已确认，且按编号查结果的契约不变。
  const still = await confirm({});
  assert.equal(still.status, 'confirmed');
  assert.equal(still.reused, true);
  const result = await env.siteMediaHandler({ action: 'getSiteMediaUploadResult',
    projectId: ids.projectId, requestId: 'req-old-format', uploadId: prepared.uploadId });
  assert.equal(result.ok, true);
  assert.equal(result.found, true);
  assert.equal(result.state, 'confirmed');
  assert.equal(result.readOnly, true);

  // 巡检继续严格：省略 stage 或传错阶段都拒绝。
  const videoAssets = await inspectionUpload(env, ids, 'openid-manager', 'req-confirm-strict',
    { type: 'video', count: 1, skipConfirm: true });
  const video = videoAssets[0];
  const inspectionConfirm = body => env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
    projectId: ids.projectId, requestId: 'req-confirm-strict', uploadId: video.uploadId,
    fileID: video.fileID, mode: 'inspection', ...body });
  const noTrade = await inspectionConfirm({ stage: INSPECTION_STAGE });
  assert.equal(noTrade.ok, false, '巡检仍要求工种');
  assert.equal(noTrade.code, 'MEDIA_INTENT_BINDING_MISMATCH');
  const wrongStage = await inspectionConfirm({ stage: '木工施工', trade: INSPECTION_TRADE });
  assert.equal(wrongStage.ok, false);
  const good = await inspectionConfirm({ stage: INSPECTION_STAGE, trade: INSPECTION_TRADE });
  assert.equal(good.ok, true);
  assert.equal(good.status, 'confirmed');
});

// ============ 第48组：整改影像从准备 → 独立确认 → 提交 → 授权查看（连续取证） ============
test('整改影像连续链：准备路径→独立 siteMedia 确认→业务提交→成员授权查看', async () => {
  const env = setup(); const ids = await seed(env);
  env.db.data.projects[ids.projectId].issueWriteMode = 'ready';
  env.db.data.projects[ids.projectId].issueSchemaVersion = 1;
  env.db.data.projects[ids.projectId].issueEpoch = 0;
  const issueId = 'is_chain_1';
  env.db.data.issues = env.db.data.issues || {};
  env.db.data.issues[issueId] = {
    _id: issueId, projectId: ids.projectId, status: 'rectifying', version: 3,
    title: '插座高度', location: '厨房', description: '合成链路',
    reporterUserId: ids.workerUserId, reporterRole: '家庭成员', reporterLabel: '成员',
    reviewOutcome: 'need_fix', explanation: null, currentRound: 1,
    createdAt: NOW.toISOString(), updatedAt: NOW.toISOString()
  };
  env.db.data.issue_rectifications = env.db.data.issue_rectifications || {};
  env.db.data.issue_rectifications[`${issueId}:r1`] = {
    _id: `${issueId}:r1`, projectId: ids.projectId, issueId, round: 1,
    requirements: '按图调整高度', dueAt: '2026-11-12',
    workerUserId: ids.workerUserId, workerLabel: '师傅', status: 'assigned',
    assignedAt: NOW.toISOString(), assignedByUserId: ids.managerUserId,
    submission: null, decision: null
  };
  env.setOpenid('openid-worker');
  const declared = { ...declaredFor('image'), source: 'camera' };
  const prepared = await env.call('openid-worker', 'prepareIssueMediaUpload', {
    projectId: ids.projectId, issueId, requestId: 'req-chain-1', round: 1,
    clientKey: 'photo-1', submissionRequestId: 'req-chain-sub', declared });
  assert.ok(prepared.cloudPath.startsWith('temp/site-records/'), '与独立确认入口前缀一致');
  const stored = await env.storage.upload({ cloudPath: prepared.cloudPath,
    filePath: 'synthetic-chain', openid: 'openid-worker', declared });
  const confirmed = await env.siteMediaHandler({ action: 'confirmSiteMediaUpload',
    projectId: ids.projectId, requestId: 'req-chain-1', uploadId: prepared.uploadId,
    fileID: stored.fileID, mode: 'rectification', issueId, round: 1 });
  assert.equal(confirmed.ok, true, confirmed.message || '整改影像应可独立确认');
  assert.equal(confirmed.status, 'confirmed');
  assert.ok(confirmed.attemptId, '返回正式固化尝试标识');
  const submitted = await env.call('openid-worker', 'submitRectification', {
    projectId: ids.projectId, issueId, expectedVersion: 3, requestId: 'req-chain-sub',
    note: '已调整并复测', media: [{ uploadId: prepared.uploadId, fileID: stored.fileID }] });
  assert.equal(submitted.status, 'awaiting_owner');
  const asset = env.db.data.media_assets[prepared.uploadId];
  assert.equal(asset.recordId, `${issueId}:r1`, '影像绑定本轮整改');
  const detail = await env.call('openid-worker', 'getIssue', { projectId: ids.projectId, issueId });
  assert.equal(detail.rectifications[0].submission.media[0].id, prepared.uploadId);
  env.setOpenid('openid-manager');
  const access = await env.call('openid-manager', 'getIssueMediaAccess',
    { projectId: ids.projectId, issueId, mediaId: prepared.uploadId });
  assert.ok(access.url.startsWith('https://'), '同项目成员可取得短期链接');
});
