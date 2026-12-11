const material = require('./material-batch');
const { materialState } = require('./completion');
const { isDeepStrictEqual } = require('node:util');
const design = require('./design-model');
const extra = require('./extra-work');
const { STATUS_TEXT: issueStatus } = require('./issue-service');

const PAGE = 50;
const LIMIT = 48 * 1024 * 1024;
const label = { active: '施工中', completed: '已完工', passed: '通过', accepted: '通过', applied: '已申请',
  working: '施工中', submitted: '已送审', review: '待主业主验收', returned: '已退回', rejected: '未通过', resolved: '已解决',
  confirmed: '已确认', checking: '待检查', closed: '已关闭', rectifying: '整改中', awaitingOwner: '待主业主验收',
  cancelled: '已取消', terminated: '终止施工' };
const status = value => material.labels[value] || label[value] || value || '';
const segment = (value, max = 96) => {
  const name = String(value ?? '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim()
    .replace(/^[. ]+|[. ]+$/g, '').slice(0, max) || '未分类';
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? '_' + name : name;
};
const operator = row => [row.actorName || row.by || row.label || row.actorLabel || '',
  row.actorUserId || row.userId || row.actorId || '', row.actorRole || row.role || '', row.at || row.createdAt || ''];
const data = (row, keys) => keys.map(key => row?.[key]).filter(value => value != null && value !== '').join(' / ');
const form = row => data(row, ['name', 'brand', 'spec', 'quantity', 'unit', 'date', 'location']);
const sheets = {
  人员: ['账号', '姓名', '岗位', '工种', '状态', '加入时间', '退出时间'],
  施工: ['施工记录号', '类型', '阶段', '工种', '业务日期', '发布时间', '位置', '说明', '作者', '账号', '岗位', '影像版本', '包内附件', '安排快照'],
  问题: ['问题号', '记录类型', '版本或轮次', '阶段', '标题', '状态', '说明', '署名', '账号', '岗位', '操作时间', '包内附件', '检查依据'],
  材料: ['批次号', '记录类型', '版本', '状态', '材料资料', '说明', '署名', '账号', '岗位', '操作时间', '包内附件'],
  验收: ['阶段', '版本', '动作', '结果', '说明', '署名', '账号', '岗位', '操作时间', '包内附件', '清单及节点', '交付内容'],
  操作时间: ['业务', '记录号', '动作', '署名', '账号', '岗位', '操作时间', '记录内容'],
  影像更正: ['施工记录号', '更正号', '状态', '原版', '生效版', '原因', '申请人', '申请账号', '申请岗位', '申请时间', '确认人', '确认账号', '确认岗位', '确认时间', '原影像', '补拍影像', '更正前完整影像'],
  设计资料: ['资料号', '类型', '名称', '空间', '版本', '链接', '署名', '账号', '岗位', '操作时间', '包内附件'],
  增项: ['增项号', '版本', '动作', '状态', '名称', '说明', '署名', '账号', '岗位', '操作时间', '包内附件', '报价、安排及结算'],
  影像索引: ['业务绑定', '原编号', '类型', '拍摄时间', '包内路径', '字节', 'SHA-256']
};
const list = value => Array.isArray(value) ? value : [];
const byId = rows => new Map(rows.map(row => [row._id, row]));

function hasCompleteZipDirectory(archive, count) {
  if (!Buffer.isBuffer(archive) || archive.length <= 22 || archive.readUInt32LE(0) !== 0x04034b50) return false;
  // 生成器产出单卷、无注释的普通 ZIP。
  const end = archive.length - 22;
  if (archive.readUInt32LE(end) !== 0x06054b50 || archive.readUInt32LE(end + 4) !== 0 ||
      archive.readUInt16LE(end + 8) !== count || archive.readUInt16LE(end + 10) !== count ||
      archive.readUInt16LE(end + 20) !== 0) return false;
  const start = archive.readUInt32LE(end + 16);
  if (start < 30 || start + archive.readUInt32LE(end + 12) !== end) return false;
  let entry = start;
  for (let i = 0; i < count; i++) {
    if (entry + 46 > end || archive.readUInt32LE(entry) !== 0x02014b50 ||
        archive.readUInt16LE(entry + 34) !== 0) return false;
    entry += 46 + archive.readUInt16LE(entry + 28) +
      archive.readUInt16LE(entry + 30) + archive.readUInt16LE(entry + 32);
  }
  return entry === end;
}

async function exportProjectArchive({ authorize, db, get, add, nextId, at, check, hash, runtime }) {
  const { actor, project } = await authorize();
  const projectId = project._id;
  const id = nextId('archive');
  const exportedAt = at();
  const date = new Date(Date.parse(exportedAt) + 8 * 3600000).toISOString().slice(0, 10);
  const filename = segment(project.name) + '+' + date + '.zip';
  const table = Object.fromEntries(Object.entries(sheets).map(([name, headers]) => [name, [headers]]));
  const files = [];
  const writer = runtime.writer?.({projectId,actorUserId:actor.user._id,archiveId:id,exportedAt,add,authorize});
  let bytes = 0;

  async function scan(name, category) {
    const rows = [], seen = new Set();
    for (let offset = 0; ; offset += PAGE) {
      let page;
      try {
        page = (await db.collection(name).where({ projectId }).orderBy('_id', 'asc').skip(offset).limit(PAGE).get())?.data;
      } catch { /* The project may have a read failure rather than an empty collection. */ }
      check(Array.isArray(page) && page.length <= PAGE, 'ARCHIVE_SOURCE_UNAVAILABLE', '无法完整读取' + category + '，请重试。');
      for (const row of page) {
        check(row.projectId === projectId && typeof row._id === 'string' && row._id && !seen.has(row._id),
          'ARCHIVE_SOURCE_UNAVAILABLE', category + '项目归属或分页异常，请重试。');
        seen.add(row._id);
        rows.push(row);
      }
      if (page.length < PAGE) return rows;
    }
  }

  function fileCheck(ok, name) {
    check(ok, 'ARCHIVE_FILE_UNAVAILABLE', '缺少或无法核实必需文件：' + name + '。完整档案尚未生成，请恢复后重试。');
  }
  async function readFile(path, read, expected, digest, binding, fileId, type, capturedAt) {
    let buffer;
    try { buffer = await read(); } catch { /* Include the business path in the error returned to the page. */ }
    fileCheck(Buffer.isBuffer(buffer) && buffer.length > 0 &&
      (expected == null || expected === buffer.length) && (!digest || hash(buffer) === digest), path);
    bytes += buffer.length;
    if (writer) {
      await writer.file(path,buffer);
      files.push({path});
    } else {
      check(bytes <= LIMIT, 'ARCHIVE_TOO_LARGE', '本地档案附件超过 48 MB，未生成档案。');
      files.push({ path, base64: buffer.toString('base64') });
    }
    table.影像索引.push([binding, fileId, type, capturedAt || '', path, buffer.length, hash(buffer)]);
    return path;
  }
  async function media(items, folder, recordId, matches = () => true) {
    const paths = [];
    for (const [index, item] of list(items).entries()) {
      const type = item.mediaType || item.type || item.kind;
      let asset;
      try { asset = await get('media_assets', item.id); } catch { /* Checked below. */ }
      const ext = type === 'video' ? 'mp4' : (item.contentType || asset?.declared?.contentType) === 'image/png' ? 'png' : 'jpg';
      const path = folder + '/' + String(index + 1).padStart(2, '0') + '-' + segment(item.id) + '.' + ext;
      fileCheck(asset?.projectId === projectId && asset.recordId === recordId && asset.status === 'confirmed' &&
        asset.finalization?.state === 'confirmed' && asset.mediaType === type && ['image', 'video'].includes(type) &&
        typeof asset.finalFileID === 'string' && asset.finalFileID &&
        (!item.fileID || item.fileID === asset.finalFileID) && (!item.finalFileID || item.finalFileID === asset.finalFileID) &&
        (!item.capturedAt || item.capturedAt === asset.capturedAt) && matches(asset), path);
      paths.push(await readFile(path, () => runtime.readMedia({ projectId, fileID: asset.finalFileID }),
        item.bytes ?? asset.declared?.bytes, item.contentSha256 || asset.frozen?.sha256, recordId, item.id, type, asset.capturedAt));
    }
    return paths.join('\n');
  }
  async function document(item, folder, record, version, isDesign) {
    const path = folder + '/' + segment(item.id) + '/' + segment(item.name, 120);
    const bucket = isDesign ? 'design' : 'extra_work';
    return readFile(path, async () => {
      const file = await get(bucket + '_files', item.id);
      const partLength = isDesign ? design.partBytes : extra.partBytes;
      if (file?.projectId !== projectId || file.recordId !== record || file.name !== item.name ||
          (isDesign ? file.boundVersion !== version : file.version !== version - 1) ||
          !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || file.bytes > LIMIT ||
          file.next !== Math.ceil(file.bytes / partLength)) return null;
      const parts = [];
      for (let part = 0; part < file.next; part++) {
        const key = (isDesign ? 'dp' : 'xp') + '_' + hash(JSON.stringify([item.id, part])).slice(0, 40);
        const chunk = await get(bucket + '_file_parts', key);
        if ((isDesign ? chunk?.fileId : chunk?.documentId) !== item.id || chunk.part !== part ||
            typeof chunk.base64 !== 'string') return null;
        const decoded = Buffer.from(chunk.base64, 'base64');
        if (decoded.length !== Math.min(partLength, file.bytes - part * partLength) ||
            decoded.toString('base64') !== chunk.base64) return null;
        parts.push(decoded);
      }
      return Buffer.concat(parts);
    }, item.bytes, '', record, item.id, item.format || '依据', '');
  }

  const [members, records, corrections, issues, rounds, issueHistory, batches, stages, designs, extras, audits] =
    await Promise.all([
      scan('project_members', '项目成员'), scan('site_records', '施工记录'), scan('site_record_corrections', '影像更正'),
      scan('issues', '问题'), scan('issue_rectifications', '整改轮次'), scan('issue_history', '问题历史'),
      scan('material_batches', '材料批次'), scan('stage_acceptance_history', '阶段验收'),
      scan('design_records', '设计资料'), scan('extra_work', '增项历史'), scan('audit_events', '操作历史')
    ]);
  const snapshot = project.completionMaterials;
  const details = byId(batches);
  const summaries = list(snapshot?.batches);
  for (const entry of summaries) {
    const row = details.get(entry?.id);
    check(row && row.version > 0 && Array.isArray(row.history) && row.history.length === row.version &&
      row.history.every((rev, index) => rev?.version === index + 1),
      'ARCHIVE_SOURCE_UNAVAILABLE', '材料批次 ' + (entry?.id || '编号不明') + ' 缺少逐批详情或版本历史。');
    for (const [version, storedForm] of [['当前', row.form], ...row.history.map(rev => ['第' + rev.version + '版', rev.form])]) {
      try {
        material.normalizeForm(storedForm);
      } catch (error) {
        check(false, 'ARCHIVE_SOURCE_UNAVAILABLE', '材料批次 ' + row._id + ' ' + version + '：' + error.message);
      }
    }
    const expected = material.summary(row, projectId);
    check(['projectId', 'name', 'status', 'evidence', 'confirmation'].every(key =>
      isDeepStrictEqual(entry[key], expected[key])), 'ARCHIVE_SOURCE_UNAVAILABLE', '材料批次 ' + entry.id + ' 的摘要与详情不一致。');
  }
  check(materialState(snapshot, projectId).state !== 'unavailable',
    'ARCHIVE_SOURCE_UNAVAILABLE', '材料批次快照缺失或覆盖不完整，请补齐项目材料来源。');
  const indexed = new Set(summaries.map(entry => entry.id));
  for (const row of batches) check(indexed.has(row._id), 'ARCHIVE_SOURCE_UNAVAILABLE', '材料快照缺少批次 ' + row._id + '。');
  if (!members.some(row => row.userId === project.ownerUserId)) {
    table.人员.push([project.ownerUserId, actor.user.displayName || '', '负责人', '', '在册', project.createdAt || '', '']);
  }
  for (const row of members) table.人员.push([row.userId,
    row.displayName || (row.userId === project.ownerUserId ? actor.user.displayName : '') || '', list(row.roles).join('、'),
    list(row.trades).join('、'), row.status === 'active' ? '在册' : row.status, row.joinedAt, row.leftAt]);

  const correctionsById = byId(corrections);
  for (const row of records) {
    const kind = row.kind === 'inspection' ? '管家巡检' : '师傅日常记录';
    const place = '影像/' + segment(row.scheduleSnapshot?.stage) + '/' + kind + '/' + segment(row._id);
    const paths = await media(row.media, place + '/当前', row._id);
    table.施工.push([row._id, kind, row.scheduleSnapshot?.stage, row.scheduleSnapshot?.trade, row.date, row.publishedAt,
      row.location, row.note, row.authorLabel, row.authorUserId, row.actorRole, row.mediaVersion || 0, paths,
      JSON.stringify(row.scheduleSnapshot || {})]);
    const confirmedIds = list(row.correctionHistoryIds);
    for (const corrId of [...confirmedIds, ...(row.pendingCorrectionId ? [row.pendingCorrectionId] : [])]) {
      const c = correctionsById.get(corrId);
      const confirmed = confirmedIds.includes(corrId);
      const folder = place + '/更正历史/' + segment(corrId);
      fileCheck(c?.recordId === row._id && c.previous && c.replacement && c.submitted && confirmed === !!c.confirmed, folder);
      const previous = await media([c.previous], folder + (confirmed ? '/原件（已更正）' : '/原件'), row._id);
      const replacement = await media([c.replacement], folder + (confirmed ? '/补拍件（已生效）' : '/补拍件（待确认）'),
        row._id, asset => asset.correctionId === c._id);
      const history = await media(c.previousMedia, folder + '/更正前整组', row._id);
      table.影像更正.push([row._id, c._id, confirmed ? '已更正' : '待确认', c.baseVersion, c.appliedVersion, c.reason,
        ...operator(c.submitted), ...operator(c.confirmed || {}), previous, replacement, history]);
      table.操作时间.push(['影像更正', c._id, '提交更正', ...operator(c.submitted), c.reason]);
      if (c.confirmed) table.操作时间.push(['影像更正', c._id, '确认更正', ...operator(c.confirmed), c.reason]);
    }
  }

  const issuesById = byId(issues);
  const issueFolder = (row, kind) => '影像/' + segment(row.stage) + '/' + kind + '/' + segment(row._id);
  for (const row of issues) {
    const paths = await media(row.originalMedia, issueFolder(row, '问题登记'), row._id, a => a.mode === 'issueReport');
    table.问题.push([row._id, '问题', row.version, row.stage, row.title, issueStatus[row.status] || status(row.status),
      data(row, ['location', 'description']), row.reporterLabel, row.reporterUserId, row.reporterRole, row.createdAt, paths]);
  }
  for (const row of rounds) {
    const issue = issuesById.get(row.issueId);
    fileCheck(issue, '整改轮次/' + row._id);
    const submission = row.submission || {};
    const paths = await media(submission.media, issueFolder(issue, '问题整改') + '/第' + row.round + '轮', row._id,
      a => a.issueId === row.issueId);
    table.问题.push([row.issueId, '整改', row.round, issue.stage, issue.title, status(row.status), submission.note,
      '', submission.submittedByUserId || row.workerUserId, '师傅', submission.submittedAt, paths]);
  }
  for (const row of issueHistory) {
    const issue = issuesById.get(row.issueId);
    fileCheck(issue, '问题历史/' + row._id);
    table.问题.push([row.issueId, row.action, row.version, issue.stage, issue.title, issueStatus[row.afterStatus] || status(row.afterStatus),
      row.note, ...operator(row), '', row.facts?.basis]);
  }

  for (const row of batches) {
    const folder = '影像/' + segment(row.stage) + '/材料批次/' + segment(row._id);
    const bound = asset => asset.mode === 'materialBatch';
    const paths = await media(row.media, folder + '/当前', row._id, bound);
    table.材料.push([row._id, '当前批次', row.version, status(material.statusOf(row)), form(row.form), '',
      ...operator(row.confirmation || {}), paths]);
    for (const entry of list(row.history)) {
      const evidence = await media(entry.media, folder + '/第' + entry.version + '版', row._id, bound);
      table.材料.push([row._id, material.actionLabels[entry.operation] || entry.operation, entry.version, '', form(entry.form),
        entry.note, ...operator(entry), evidence]);
    }
  }

  const stageResults = new Map();
  for (const row of stages) {
    const sources = row.evidenceVersion == null ? [row] :
      stages.filter(source => source.stage === row.stage && source.version === row.evidenceVersion);
    fileCheck(sources.length === 1, row.stage + '第' + row.version + '版');
    const paths = await media(row.media, '影像/' + segment(row.stage) + '/阶段验收/第' + row.version + '版',
      sources[0]._id, a => a.mode === 'stageAcceptance' && a.stage === row.stage);
    table.验收.push([row.stage, row.version, row.operation, status(row.status), row.note,
      ...operator(row), paths, JSON.stringify({ checks: row.checks, node: row.node }), row.handover ? JSON.stringify(row.handover) : '']);
    if (!stageResults.has(row.stage) || stageResults.get(row.stage).version < row.version) stageResults.set(row.stage, row);
  }

  const panorama = [];
  for (const row of designs) {
    check(Array.isArray(row.history) && row.history.length === row.version &&
      row.history.every((rev, index) => rev.version === index + 1),
    'ARCHIVE_SOURCE_UNAVAILABLE', '无法完整读取设计资料 ' + row._id + ' 的历史版本。');
    for (const rev of list(row.history)) {
      const kind = design.kinds[rev.kind];
      const folder = '设计资料/' + segment(kind) + '/' + segment(row._id) + '/第' + rev.version + '版';
      const paths = [];
      fileCheck(Array.isArray(rev.files) && rev.files.length > 0, folder);
      for (const item of rev.files) paths.push(await document(item, folder, row._id, rev.version, true));
      table.设计资料.push([row._id, kind, rev.name, rev.space, rev.version, rev.link, ...operator(rev), paths.join('\n')]);
      if (rev.kind === 'panorama') panorama.push([row._id, rev.name, rev.space, rev.version, rev.link, paths.join('\n')].join(' ｜ '));
    }
  }

  for (const row of extras) {
    let proposal, proposalVersion;
    check(row.version > 0 && list(row.history).length === row.version, 'ARCHIVE_SOURCE_UNAVAILABLE', '增项 ' + row._id + ' 缺少历史版本。');
    for (const [index, rev] of row.history.entries()) {
      if (rev.proposal) {
        proposal = rev.proposal;
        proposalVersion = rev.proposalVersion;
      }
      check(proposal?.name && proposal.stage && rev.version === index + 1 &&
        rev.proposalVersion === proposalVersion && (!extra.proposalOps.includes(rev.operation) || rev.proposal),
        'ARCHIVE_SOURCE_UNAVAILABLE', '增项 ' + row._id + ' 第' + rev.version + '版缺少对应报价。');
      const folder = '影像/' + segment(proposal.stage) +
        '/增项/' + segment(row._id) + '/第' + rev.version + '版';
      const paths = [];
      for (const item of list(rev.evidence)) {
        if (item.kind === 'file') paths.push(await document(item, folder, row._id, rev.version, false));
      }
      const visuals = await media(list(rev.evidence).filter(x => x.kind !== 'file'), folder, row._id);
      if (visuals) paths.push(visuals);
      table.增项.push([row._id, rev.version, rev.operation, status(rev.status), proposal.name,
        rev.note, ...operator(rev), paths.join('\n'), JSON.stringify({
          proposal, proposalVersion, assignment: rev.assignment, settlement: rev.settlement, cancellation: rev.cancellation,
          ...(rev.actual ? { actual: rev.actual } : {})
        })]);
    }
  }
  if (writer) {
    table.售后 = [['报修编号','版本','标题','位置','状态','说明','账号','角色','时间','附件']];
    for (const row of await scan('warranty_records','售后')) {
      check(row.version>0 && Array.isArray(row.history) && row.history.length===row.version &&
        row.history.every((r,i)=>r.version===i+1 && Array.isArray(r.media)),
        'ARCHIVE_SOURCE_UNAVAILABLE','售后记录缺少历史版本。');
      for (const rev of row.history) {
        const path='售后/'+segment(row._id)+'/第'+rev.version+'版';
        const refs=await media(rev.media,path,row._id,a=>a.boundVersion===rev.version);
        table.售后.push([row._id,rev.version,row.form.title,row.form.location,status(rev.status),rev.note,
          rev.actorUserId,rev.role,rev.at,refs]);
      }
    }
  }
  for (const row of audits) table.操作时间.push(['业务审计', row._id, row.action, ...operator(row),
    JSON.stringify({ subject: row.subjectUserId, before: row.before, after: row.after })]);

  const summary = [
    ['项目人员', table.人员.slice(1).map(row => data(row, [0, 1, 2, 3, 4]))],
    ['施工进度', table.施工.slice(1).map(row => data(row, [0, 1, 2, 3, 4, 6, 7]))],
    ['问题', issues.map(row => [row._id, row.title, issueStatus[row.status] || status(row.status), row.location].filter(Boolean).join(' / '))],
    ['材料批次', batches.map(row => [row._id, form(row.form), status(material.statusOf(row))].join(' / '))],
    ['阶段验收结果', [...stageResults.values()].map(row => [row.stage, '第' + row.version + '版', status(row.status), row.note || ''].join(' / '))]
  ];
  const expectedNames = ['项目总报告.pdf', '项目明细.xlsx', '全景链接清单.txt', ...files.map(file => file.path)];
  if (writer) {
    const out=await writer.finish({project:{id:projectId,name:project.name,completedAt:project.completedAt,exportedAt},
      table,summary,panorama});
    const seen=new Set(out.names);
    check(seen.size===expectedNames.length && expectedNames.every(name=>seen.has(name)),
      'ARCHIVE_BUILD_FAILED','档案文件不全，请重试。');
    await authorize();
    const manifest={projectId,actorUserId:actor.user._id,archiveId:id,filename,bytes:out.bytes,
      sha256:out.sha256,parts:out.parts,expiresAt:out.expiresAt};
    await add('project_archive_exports',{_id:id,...manifest,actorRole:'负责人',exportedAt,fileCount:files.length});
    return manifest;
  }
  let archive, names;
  try {
    archive = await runtime.build({ project: { id: projectId, name: project.name, status: status(project.status),
      completedAt: project.completedAt, exportedAt }, table, summary, panorama, files });
    if (hasCompleteZipDirectory(archive, expectedNames.length)) {
      names = await runtime.verify(archive);
    }
  } catch { /* Runtime details stay on the local host. */ }
  const seen = new Set(Array.isArray(names) ? names : []);
  check(Array.isArray(names) && names.length === expectedNames.length && seen.size === names.length &&
    expectedNames.every(name => seen.has(name)),
    'ARCHIVE_BUILD_FAILED', '无法生成完整档案，请重试。');
  await authorize();
  const manifest = { projectId, actorUserId: actor.user._id, archiveId: id, filename, bytes: archive.length, sha256: hash(archive) };
  await add('project_archive_exports', { _id: id, actorRole: '负责人',
    ...manifest, exportedAt, fileCount: files.length });
  return { ...manifest, base64: archive.toString('base64') };
}

module.exports = { exportProjectArchive };
