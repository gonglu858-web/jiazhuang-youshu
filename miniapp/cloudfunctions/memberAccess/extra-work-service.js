const model = require('./extra-work');
const { validDeclaredMedia, buildCloudPath } = require('./site-media-service');

const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
const collections = { work: 'extra_work', receipts: 'extra_work_receipts', files: 'extra_work_files', parts: 'extra_work_file_parts' };

function createExtraWorkService({ get, add, update, transaction, findPage, audit, at, now, check, hash, setField,
  readProjectAccess, assertMediaAdmission, storage, listSchedules }) {
  const key = (prefix, ...fields) => prefix + '_' + hash(JSON.stringify(fields)).slice(0, 40);
  const memberKey = (projectId, userId) => 'm_' + hash(projectId + ':' + userId).slice(0, 40);
  const receiptKey = (event, actor) => key('xr', event.projectId, actor.user._id, event.requestId);
  const writable = project => project.status === 'active' && project.scheduleWriteMode === 'ready' && !!setField;
  async function access(event, actor, source) {
    const { project, member } = await readProjectAccess(event.projectId, actor, source);
    const roles = model.roles(member, project, actor.user._id);
    if (actor.isAdmin && !roles.includes('负责人')) roles.push('负责人');
    return { project, member, roles, actorId: actor.user._id, priced: model.priceVisible(roles, member), writable: writable(project) };
  }
  async function byProject(name, where, source) {
    const ids = [];
    for (let skip = 0; ; skip += 50) {
      const page = await findPage(name, where, { orderBy: [{ field: '_id', direction: 'asc' }], skip, limit: 50 }, source);
      ids.push(...page);
      if (page.length < 50) return ids;
    }
  }
  async function rowAt(event, source) {
    if (event.extraId == null) return null;
    check(token(event.extraId), 'BAD_INPUT', '增项编号无效。');
    const row = await get(collections.work, event.extraId, source);
    check(row?.projectId === event.projectId, 'NO_ACCESS', '找不到本项目的增项。');
    return row;
  }
  function bound(event, actor) {
    check(event.expectedActor === actor.user._id, 'NO_ACCESS', '原笔与当前账号不符。');
    check(token(event.requestId) && Number.isSafeInteger(event.expectedVersion) && event.expectedVersion >= 0,
      'BAD_INPUT', '增项请求编号或版本无效。');
  }
  async function checkWrite(event, actor, source) {
    const ctx = await access(event, actor, source);
    const row = await rowAt(event, source);
    const spec = model.operations[event.operation];
    check(Object.hasOwn(model.operations, event.operation) && ctx.roles.includes(spec[0]) &&
      (spec[0] !== '师傅' || model.assignedTo(row, ctx.actorId)), 'NO_ACCESS', '当前账号没有本笔增项操作权限。');
    check(ctx.writable, 'PROJECT_NOT_WRITABLE', '当前项目不可修改增项。');
    check(event.expectedVersion === (row?.version || 0), 'EXTRA_VERSION_CONFLICT', '增项版本已变化，请重新查看。');
    check(model.actions(row, ctx.roles, ctx.actorId, true).includes(event.operation),
      'EXTRA_STATE_CONFLICT', '当前状态不能执行此操作。');
    return { ...ctx, row };
  }
  const publicMember = member => ({ id: member.userId, name: member.displayName || '成员 ' + member.userId.slice(-6) });
  function grantRoles(ctx, member) {
    return model.roles(member, ctx.project, member.userId).filter(role =>
      role === '家庭成员' && ctx.roles.includes('主业主') || role === '设计师' && ctx.roles.includes('负责人'));
  }
  // 一次授权意图只对应一个成员关系、一个授权版本和一个操作者。
  function grantIntent(ctx, member, role) {
    const revision = member.extraPriceRevision?.[role] ?? 0;
    check(Number.isSafeInteger(revision) && revision >= 0 && revision < Number.MAX_SAFE_INTEGER &&
      Number.isSafeInteger(member.version) && member.version >= 0, 'EXTRA_VERSION_CONFLICT', '授权版本待核实。');
    const allowed = model.hasPriceGrant(member, role);
    return { revision, allowed, requestId: key('grant', ctx.project._id, ctx.actorId, ctx.member?.version,
      member.userId, member.version, role, revision, !allowed) };
  }
  function samePriceVersion(first, latest) {
    return ['家庭成员', '设计师'].every(role =>
      (first.member?.extraPriceRevision?.[role] ?? 0) === (latest.member?.extraPriceRevision?.[role] ?? 0));
  }
  async function list(event, actor) {
    const ctx = await access(event, actor);
    const { roles, actorId } = ctx;
    const canList = model.managed(roles);
    const row = await rowAt(event);
    const workerOnly = event.workerOnly === true || !canList;
    check(!row || (workerOnly ? model.workerDetails(row, roles, actorId) : canList), 'NO_ACCESS', '本增项不可查看。');
    const rows = canList && !workerOnly && !row ? await byProject(collections.work, { projectId: event.projectId }) : [];
    const members = canList && !workerOnly && ctx.writable && roles.some(role => ['管家', '主业主', '负责人'].includes(role))
      ? await byProject('project_members', { projectId: event.projectId, status: 'active' }) : [];
    const dispatchable = model.actions(row, roles, actorId, ctx.writable).some(op => model.dispatchOps.includes(op));
    const candidates = dispatchable ? members.filter(member => model.candidate(row, member)) : [];
    const active = await Promise.all(candidates.map(member => get('users', member.userId)));
    const current = await access(event, actor);
    check(current.member?.version === ctx.member?.version && current.writable === ctx.writable &&
      JSON.stringify(current.roles) === JSON.stringify(roles), 'NO_ACCESS', '项目资格已变化，请重新读取。');
    const priced = current.priced && ctx.priced && samePriceVersion(ctx, current);
    const workers = candidates.filter((_member, i) => active[i]?.status === 'active').map(publicMember);
    const grants = members.flatMap(member => grantRoles(ctx, member).map(role => ({
      ...publicMember(member), role, ...grantIntent(current, member, role)
    })));
    const summary = value => {
      const { history, ...out } = model.projection(value, roles, actorId, priced, ctx.writable);
      return out;
    };
    return { projectId: event.projectId, actorUserId: actorId, projectName: ctx.project.name,
      canList, canManage: !workerOnly && ctx.writable && roles.includes('管家'),
      canAdd: !workerOnly && model.actions(null, roles, actorId, ctx.writable).includes('add'),
      priceVisible: !workerOnly && priced, grants, workers, rows: rows.map(summary),
      extra: row ? model.projection(row, roles, actorId, priced, ctx.writable, workerOnly) : null };
  }
  async function tasks(event, actor) {
    const ctx = await access(event, actor);
    if (!ctx.roles.includes('师傅')) return [];
    const rows = await byProject(collections.work, { projectId: event.projectId, workerId: ctx.actorId });
    const current = await access(event, actor);
    check(current.member?.version === ctx.member?.version && current.roles.includes('师傅'),
      'NO_ACCESS', '项目资格已变化，请重新读取。');
    return rows.map(row => model.task(row, ctx.roles, ctx.actorId, event.date)).filter(Boolean);
  }
  async function receipt(event, actor) {
    const first = await access(event, actor);
    check(event.expectedActor === actor.user._id && token(event.requestId), 'NO_ACCESS', '原笔与当前账号不符。');
    const row = await get(collections.receipts, receiptKey(event, actor));
    const latest = await access(event, actor);
    check(latest.member?.version === first.member?.version, 'NO_ACCESS', '项目资格已变化，请重新读取。');
    return { projectId: event.projectId, requestId: event.requestId, found: !!row,
      ...(row ? { extraId: row.extraId, version: row.version } : {}) };
  }
  async function grant(event, actor) {
    check(token(event.userId) && typeof event.allowed === 'boolean' && ['家庭成员', '设计师'].includes(event.role),
      'BAD_INPUT', '增项金额授权资料无效。');
    return transaction(async tx => {
      const ctx = await access(event, actor, tx);
      const memberId = memberKey(event.projectId, event.userId);
      const member = await get('project_members', memberId, tx);
      check(ctx.writable && member?.projectId === event.projectId && member.userId === event.userId &&
        grantRoles(ctx, member).includes(event.role), 'NO_ACCESS', '无权为该成员设置增项金额权限。');
      const { allowed: before, revision, requestId } = grantIntent(ctx, member, event.role);
      const last = member.extraPriceLast?.[event.role];
      const replay = last && last.requestId === event.requestId && last.actor === ctx.actorId &&
        last.actorVersion === (ctx.member?.version ?? null) && event.expectedRevision === revision - 1 &&
        last.memberVersion === member.version && last.allowed === event.allowed && before === event.allowed;
      check(replay || (event.expectedRevision === revision && event.requestId === requestId && before !== event.allowed),
        'EXTRA_VERSION_CONFLICT', '授权状态已变化，请重新读取后再决定。');
      if (!replay) {
        const value = event.allowed ? member.version : null;
        await update('project_members', memberId, {
          extraPriceAccess: setField({ ...member.extraPriceAccess, [event.role]: value }),
          extraPriceRevision: setField({ ...member.extraPriceRevision, [event.role]: revision + 1 }),
          extraPriceLast: setField({ ...member.extraPriceLast, [event.role]: {
            requestId, actor: ctx.actorId, actorVersion: ctx.member?.version ?? null,
            memberVersion: member.version, allowed: event.allowed } })
        }, tx);
        await audit(tx, actor.user, event.role === '家庭成员' ? '主业主' : '负责人', 'extraWork.priceAccess',
          event.projectId, event.userId, { allowed: before }, { allowed: event.allowed, role: event.role, revision: revision + 1, requestId });
      }
      return { projectId: event.projectId, userId: event.userId, allowed: event.allowed, role: event.role };
    });
  }
  async function prepare(event, actor) {
    bound(event, actor);
    const d = event.declared;
    check(token(event.clientKey) && validDeclaredMedia(d) && d.source === 'camera' &&
      (model.cameraOps.includes(event.operation) || model.proposalOps.includes(event.operation) &&
        d.mediaType === 'image' && d.bytes <= model.documentLimit),
    'BAD_INPUT', '请提供本次现场拍摄的有效影像。');
    const declared = { mediaType: d.mediaType, contentType: d.contentType, bytes: d.bytes,
      durationSeconds: d.durationSeconds || 0, capturedAt: d.capturedAt, source: 'camera' };
    const declarationHash = hash(JSON.stringify(declared));
    return transaction(async tx => {
      await checkWrite(event, actor, tx);
      const { scope } = await assertMediaAdmission({ ...event, mode: 'extraWork', batchId: event.extraId ?? null,
        materialVersion: event.expectedVersion }, actor, tx);
      const record = receiptKey(event, actor);
      const uploadId = key('sx', record, event.clientKey);
      const cloudPath = buildCloudPath(event.projectId, record, uploadId, d.mediaType);
      const prior = await get('media_assets', uploadId, tx);
      if (prior) check(prior.declarationHash === declarationHash && prior.mode === scope.mode &&
        prior.batchId === scope.batchId && prior.operation === scope.operation && prior.materialVersion === scope.materialVersion,
      'MEDIA_DECLARATION_MISMATCH', '原影像或增项版本已变化。');
      else await add('media_assets', { _id: uploadId, ...scope, cloudPath, mediaType: d.mediaType, declared, declarationHash,
        source: 'camera', capturedAt: d.capturedAt, status: 'pending', recordId: null, fileID: null, finalization: null,
        createdAt: at(), expiresAt: new Date(now().getTime() + 1800000).toISOString() }, tx);
      return { projectId: event.projectId, requestId: event.requestId, uploadId, cloudPath, confirmed: prior?.status === 'confirmed' };
    });
  }
  async function putDocument(event, actor) {
    bound(event, actor);
    const { clientKey, name, bytes, part, base64 } = event;
    const extension = typeof name === 'string' && name.length <= 120 &&
      /^[^\\/:*?"<>|\x00-\x1f]+\.[a-z0-9]+$/i.test(name) ? name.split('.').at(-1).toLowerCase() : '';
    const count = Math.ceil(bytes / model.partBytes);
    check(token(clientKey) && model.proposalOps.includes(event.operation) && model.allowedExtensions.includes(extension) &&
      Number.isSafeInteger(bytes) && bytes > 0 && bytes <= model.documentLimit &&
      Number.isSafeInteger(part) && part >= 0 && part < count &&
      typeof base64 === 'string' && base64.length <= model.partBytes * 4 / 3 + 4, 'BAD_INPUT', '报价依据文件或分段无效。');
    const data = Buffer.from(base64, 'base64');
    check(data.toString('base64') === base64 && data.length === Math.min(model.partBytes, bytes - part * model.partBytes),
      'BAD_INPUT', '报价依据文件长度不符。');
    const id = key('xd', receiptKey(event, actor), clientKey), partId = key('xp', id, part);
    return transaction(async tx => {
      await checkWrite(event, actor, tx);
      const former = await get(collections.files, id, tx);
      if (former) check(former.name === name && former.bytes === bytes && former.extraId === (event.extraId ?? null) &&
        former.version === event.expectedVersion && former.operation === event.operation, 'MEDIA_DECLARATION_MISMATCH', '原报价依据资料已变化。');
      const saved = await get(collections.parts, partId, tx);
      const next = former?.next || 0;
      check(part <= next && (part === next || saved?.base64 === base64), 'MEDIA_DECLARATION_MISMATCH', '请沿原文件及顺序继续上传。');
      if (part === next) {
        await add(collections.parts, { _id: partId, documentId: id, part, base64 }, tx);
        if (former) await update(collections.files, id, { next: next + 1 }, tx);
        else await add(collections.files, { _id: id, name, bytes, next: 1, projectId: event.projectId,
          actorId: actor.user._id, extraId: event.extraId ?? null, version: event.expectedVersion,
          requestId: event.requestId, operation: event.operation, recordId: null }, tx);
      }
      return { projectId: event.projectId, requestId: event.requestId, documentId: id, part };
    });
  }
  const readyMedia = asset => asset?.mode === 'extraWork' && asset.status === 'confirmed' && asset.source === 'camera' &&
    asset.finalization?.state === 'confirmed' && asset.frozen?.detection?.verdict === 'pass' && typeof asset.finalFileID === 'string' && asset.finalFileID;
  async function save(event, actor) {
    bound(event, actor);
    let input;
    try { input = model.payload(event); } catch (error) { check(false, 'BAD_INPUT', error.message); }
    const evidenceIds = event.evidenceIds ?? [];
    check(Array.isArray(evidenceIds) && evidenceIds.length <= 10 && evidenceIds.every(token) &&
      new Set(evidenceIds).size === evidenceIds.length, 'BAD_INPUT', '影像或依据编号无效。');
    const receiptId = receiptKey(event, actor), binding = event.extraId ?? null;
    const digest = hash(JSON.stringify([binding, event.expectedVersion, input, evidenceIds]));
    return transaction(async tx => {
      await access(event, actor, tx);
      const prior = await get(collections.receipts, receiptId, tx);
      if (prior) {
        check(prior.digest === digest, 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD', '该编号已用于不同提交内容。');
        return { projectId: event.projectId, requestId: event.requestId, extraId: prior.extraId, version: prior.version, reused: true };
      }
      const { row, project, actorId } = await checkWrite(event, actor, tx);
      const id = row?.id || key('extra', receiptId);
      if (input.assignment) {
        const worker = await get('project_members', memberKey(event.projectId, input.assignment.workerId), tx);
        const user = await get('users', input.assignment.workerId, tx);
        check(user?.status === 'active' && model.candidate(row, worker),
          'EXTRA_ASSIGNEE_UNAVAILABLE', '所选师傅已不可接单，请重新选择同工种的在册师傅。');
      }
      const evidence = [];
      for (const item of evidenceIds) {
        if (item.startsWith('xd_')) {
          const doc = await get(collections.files, item, tx);
          check(doc?.projectId === event.projectId && doc.actorId === actorId && doc.requestId === event.requestId &&
            doc.extraId === binding && doc.version === event.expectedVersion && doc.operation === input.operation &&
            !doc.recordId && doc.next === Math.ceil(doc.bytes / model.partBytes), 'EXTRA_EVIDENCE_UNBOUND', '附件未完成上传或不属于本笔。');
          evidence.push({ id: item, kind: 'file', name: doc.name });
        } else {
          const asset = await get('media_assets', item, tx);
          check(readyMedia(asset) && !asset.recordId && asset.projectId === event.projectId &&
            asset.ownerUserId === actorId && asset.ownerOpenid === actor.user.openid && asset.requestId === event.requestId &&
            asset.batchId === binding && asset.materialVersion === event.expectedVersion && asset.operation === input.operation,
          'EXTRA_EVIDENCE_UNBOUND', '现场影像未确认或不属于本笔。');
          evidence.push({ id: item, kind: asset.mediaType, name: asset.capturedAt });
        }
      }
      let next;
      try { next = model.advance(row, input, evidence, { id: actorId, name: '成员 ' + actorId.slice(-6) }, at()); }
      catch (error) { check(false, 'BAD_INPUT', error.message); }
      const workerId = !model.terminal.includes(next.status) ? next.assignment?.workerId || null : null;
      for (const item of evidence) await update(item.kind === 'file' ? collections.files : 'media_assets', item.id,
        { recordId: id }, tx);
      if (row) {
        const { proposal, assignment, history, ...fields } = next;
        delete fields._id;
        await update(collections.work, id, { ...fields, workerId, proposal: setField(proposal), assignment: setField(assignment), history: setField(history) }, tx);
      } else await add(collections.work, { ...next, id, _id: id, projectId: event.projectId, workerId }, tx);
      if ((row?.workerId || null) !== workerId) {
        const assignments = { ...project.extraWorkAssignments };
        if (workerId) assignments[id] = workerId;
        else delete assignments[id];
        await update('projects', event.projectId, { extraWorkAssignments: setField(assignments) }, tx);
      }
      await add(collections.receipts, { _id: receiptId, projectId: event.projectId, extraId: id, version: next.version, digest }, tx);
      await audit(tx, actor.user, model.operations[input.operation][0], 'extraWork.' + input.operation, event.projectId, workerId,
        row ? { id, version: row.version, status: row.status, ...(input.assignment ? { workerId: row.workerId || null } : {}) } : null,
        { id, version: next.version, status: next.status, ...(input.assignment ? { workerId, note: input.note } : {}) });
      return { projectId: event.projectId, requestId: event.requestId, extraId: id, version: next.version, reused: false };
    });
  }
  async function openEvidence(event, actor) {
    const ctx = await access(event, actor);
    const row = await rowAt(event);
    const round = row?.history.find(item => item.version === event.historyVersion);
    const item = round?.evidence.find(value => value.id === event.evidenceId);
    const mayRead = auth => model.managed(auth.roles) && auth.member?.version === ctx.member?.version &&
      (!model.proposalOps.includes(round?.operation) || (auth.priced && samePriceVersion(ctx, auth)));
    check(item && mayRead(ctx), 'NO_ACCESS', '该版本影像或依据不可查看。');
    const envelope = { projectId: event.projectId, extraId: row.id, historyVersion: round.version, evidenceId: item.id, kind: item.kind };
    if (item.kind === 'file') {
      const file = await get(collections.files, item.id);
      check(file?.recordId === row.id && file.projectId === event.projectId && Number.isSafeInteger(event.part) &&
        event.part >= 0 && event.part < file.next, 'NO_ACCESS', '该版本依据不可查看。');
      const chunk = await get(collections.parts, key('xp', item.id, event.part));
      check(chunk?.documentId === item.id && mayRead(await access(event, actor)), 'NO_ACCESS', '该版本依据不可查看。');
      return { ...envelope, part: event.part, count: file.next, name: file.name, base64: chunk.base64 };
    }
    const a = await get('media_assets', item.id);
    check(readyMedia(a) && a.projectId === event.projectId && a.recordId === row.id && a.mediaType === item.kind &&
      storage && typeof storage.createTempURL === 'function', 'NO_ACCESS', '该版本影像不可查看。');
    // 含报价的现场依据按次鉴权后返回字节，避免撤权后仍可访问旧签发地址。
    if (model.proposalOps.includes(round.operation)) {
      check(typeof storage.readExtraEvidence === 'function', 'STORAGE_UNAVAILABLE', '当前存储不支持读取报价照片。');
      const data = await storage.readExtraEvidence({ fileID: a.finalFileID, maxBytes: model.documentLimit });
      check(Buffer.isBuffer(data) && data.length > 0 && data.length <= model.documentLimit && mayRead(await access(event, actor)),
        'NO_ACCESS', '该版本依据不可查看。');
      const count = Math.ceil(data.length / model.partBytes), part = event.part;
      check(Number.isSafeInteger(part) && part >= 0 && part < count, 'BAD_INPUT', '分页位置无效。');
      return { ...envelope, kind: 'file', part, count, name: '现场报价依据.jpg',
        base64: data.subarray(part * model.partBytes, (part + 1) * model.partBytes).toString('base64') };
    }
    const temp = await storage.createTempURL({ fileID: a.finalFileID, maxAgeSeconds: 600 });
    check(temp?.url && mayRead(await access(event, actor)), 'NO_ACCESS', '该版本影像不可查看。');
    return { ...envelope, url: temp.url };
  }
  return { getExtraWork: list, getExtraSchedule: async (event, actor) => {
    const ctx = await access(event, actor);
    const regular = event.includeRegular === true
      ? await listSchedules(event.projectId, { date: event.date, cursor: event.cursor, limit: 20 }) : {};
    const assigned = await tasks(event, actor);
    const current = await access(event, actor);
    check(current.member?.version === ctx.member?.version, 'NO_ACCESS', '项目资格已变化，请重新读取。');
    return { projectId: event.projectId, projectName: current.project.name, date: event.date || '',
      canList: model.managed(current.roles), tasks: assigned, ...regular };
  }, getExtraReceipt: receipt, setExtraPriceAccess: grant, prepareExtraMedia: prepare,
  putExtraDocument: putDocument, saveExtraWork: save, getExtraEvidence: openEvidence };
}
module.exports = { createExtraWorkService };
