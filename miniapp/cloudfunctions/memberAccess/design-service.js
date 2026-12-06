const model = require('./design-model');

const COLLECTION = 'design_records';
const FILES = 'design_files';
const PARTS = 'design_file_parts';
const RECEIPTS = 'design_receipts';

function createDesignService({ get, add, update, transaction, findPage, audit, at, hash, check, readProjectAccess, setField }) {
  const key = (prefix, ...values) => prefix + '_' + hash(JSON.stringify(values)).slice(0, 40);
  const receiptId = (event, actor) => key('dr', event.projectId, actor.user._id, event.requestId);
  const attachment = item => ({ id: item._id, format: item.format, name: item.name, bytes: item.bytes });
  async function access(event, actor, source) {
    const user = await get('users', actor.user._id, source);
    const admin = await get('app_admins', 'primary', source);
    const isAdmin = admin?.status === 'active' && admin.userId === actor.user._id;
    check(user?.status === 'active', 'NO_ACCESS', '当前账号已停用。');
    const { project, member } = await readProjectAccess(event.projectId, { user, isAdmin }, source);
    const role = isAdmin ? '负责人' : member?.status === 'active' &&
      Array.isArray(member.roles) && member.roles.includes('设计师') ? '设计师' : '';
    return { project, role, writable: !!role && project.status === 'active' && !!setField };
  }
  async function record(event, source) {
    if (event.designId == null) return null;
    check(model.token(event.designId), 'BAD_INPUT', '设计资料编号无效。');
    const row = await get(COLLECTION, event.designId, source);
    check(row?.projectId === event.projectId, 'NO_ACCESS', '找不到本项目的设计资料。');
    return row;
  }
  function bind(event, actor) {
    check(event.expectedActor === actor.user._id, 'NO_ACCESS', '原笔与当前账号不符。');
    check(model.token(event.requestId) && Number.isSafeInteger(event.expectedVersion) && event.expectedVersion >= 0,
      'BAD_INPUT', '资料请求编号或版本无效。');
  }
  function checkVersion(row, event, kind) {
    check(event.expectedVersion === (row?.version || 0), 'DESIGN_VERSION_CONFLICT', '当前版本已更新，请核对后重新建立版本。');
    check(!row || row.kind === kind, 'BAD_INPUT', '同一资料的类型不能更改。');
  }
  async function list(event, actor) {
    const ctx = await access(event, actor);
    const row = await record(event);
    const records = [];
    if (!row) {
      for (let skip = 0; ; skip += 50) {
        const page = await findPage(COLLECTION, { projectId: event.projectId },
          { orderBy: [{ field: '_id', direction: 'asc' }], skip, limit: 50 });
        records.push(...page.map(model.currentRow));
        if (page.length < 50) break;
      }
    }
    const current = await access(event, actor);
    return { projectId: event.projectId, actorUserId: actor.user._id, projectName: ctx.project.name,
      canManage: current.writable, rows: records,
      design: row ? { ...model.currentRow(row), history: row.history } : null };
  }
  async function receipt(event, actor) {
    await access(event, actor);
    check(event.expectedActor === actor.user._id && model.token(event.requestId), 'NO_ACCESS', '原笔与当前账号不符。');
    const row = await get(RECEIPTS, receiptId(event, actor));
    return { projectId: event.projectId, requestId: event.requestId, found: !!row,
      ...(row ? { designId: row.designId, version: row.version } : {}) };
  }
  async function putFile(event, actor) {
    bind(event, actor);
    const { clientKey, name, bytes, part, base64, kind } = event;
    const type = model.format(name);
    check(model.token(clientKey) && model.accepts(kind, type) && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= model.maxBytes &&
      Number.isSafeInteger(part) && part >= 0 && part < Math.ceil(bytes / model.partBytes) &&
      typeof base64 === 'string' && base64.length <= model.partBytes * 4 / 3 + 4, 'BAD_INPUT', '设计附件类型或分段无效。');
    const data = Buffer.from(base64, 'base64');
    check(data.toString('base64') === base64 && data.length === model.partLength(bytes, part) &&
      (part !== 0 || model.matchesHeader(name, data)), 'BAD_INPUT', '设计附件长度或文件格式不符。');
    const rid = receiptId(event, actor), id = key('df', rid, clientKey), partId = key('dp', id, part);
    return transaction(async tx => {
      check((await access(event, actor, tx)).writable, 'NO_ACCESS', '仅负责人或在册设计师可维护施工中的项目资料。');
      check(!await get(RECEIPTS, rid, tx), 'DESIGN_ALREADY_SAVED', '请先核对原笔保存回执。');
      const row = await record(event, tx);
      checkVersion(row, event, kind);
      const former = await get(FILES, id, tx);
      if (former) check(former.projectId === event.projectId && former.actorUserId === actor.user._id &&
        former.designId === (event.designId ?? null) && former.version === event.expectedVersion && former.requestId === event.requestId &&
        former.name === name && former.bytes === bytes && former.kind === kind && !former.recordId,
      'DESIGN_FILE_CONFLICT', '原附件或所属资料已变化。');
      const next = former?.next || 0;
      if (part < next) {
        const saved = await get(PARTS, partId, tx);
        check(saved?.fileId === id && saved.base64 === base64, 'DESIGN_FILE_CONFLICT', '已接收分段与原文件不一致。');
      } else {
        check(part === next, 'DESIGN_FILE_CONFLICT', '请按原顺序继续上传。');
        await add(PARTS, { _id: partId, fileId: id, part, base64 }, tx);
        if (former) await update(FILES, id, { next: next + 1 }, tx);
        else await add(FILES, { _id: id, projectId: event.projectId, actorUserId: actor.user._id,
          designId: event.designId ?? null, version: event.expectedVersion, requestId: event.requestId,
          kind, format: type, name, bytes, next: 1, recordId: null, boundVersion: null }, tx);
      }
      return { projectId: event.projectId, requestId: event.requestId, fileId: id, part };
    });
  }
  async function save(event, actor) {
    bind(event, actor);
    let form;
    try { form = model.normalize(event.form); } catch (error) { check(false, 'BAD_INPUT', error.message); }
    const fileIds = event.fileIds;
    check(Array.isArray(fileIds) && fileIds.length <= 9 && fileIds.every(model.token) &&
      new Set(fileIds).size === fileIds.length, 'BAD_INPUT', '资料文件编号无效。');
    const rid = receiptId(event, actor), binding = event.designId ?? null;
    const digest = hash(JSON.stringify([binding, event.expectedVersion, form, fileIds]));
    return transaction(async tx => {
      const ctx = await access(event, actor, tx);
      const prior = await get(RECEIPTS, rid, tx);
      if (prior) {
        check(prior.digest === digest, 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD', '原编号已用于其他内容。');
        return { projectId: event.projectId, requestId: event.requestId, designId: prior.designId, version: prior.version, reused: true };
      }
      check(ctx.writable, 'NO_ACCESS', '仅负责人或在册设计师可维护施工中的项目资料。');
      const row = await record(event, tx);
      checkVersion(row, event, form.kind);
      const id = row?.id || key('design', rid), version = event.expectedVersion + 1;
      const files = [];
      for (const fileId of fileIds) {
        const file = await get(FILES, fileId, tx);
        check(file?.projectId === event.projectId && file.actorUserId === actor.user._id && file.designId === binding &&
          file.version === event.expectedVersion && file.requestId === event.requestId && !file.recordId &&
          file.kind === form.kind && file.next === Math.ceil(file.bytes / model.partBytes),
        'DESIGN_FILE_UNBOUND', '附件未齐或不属于本次版本。');
        files.push(attachment(file));
      }
      try { model.validateFiles(form.kind, files); } catch (error) { check(false, 'BAD_INPUT', error.message); }
      const entry = model.revision(form, version, files, actor.user._id, ctx.role, at());
      for (const file of files) await update(FILES, file.id, { recordId: id, boundVersion: version }, tx);
      if (row) await update(COLLECTION, id, { version, history: setField([...row.history, entry]) }, tx);
      else await add(COLLECTION, { _id: id, id, projectId: event.projectId, kind: form.kind, version, history: [entry] }, tx);
      await add(RECEIPTS, { _id: rid, projectId: event.projectId, designId: id, version, digest }, tx);
      await audit(tx, actor.user, ctx.role, 'design.save', event.projectId, null,
        row ? { id, version: row.version } : null, { id, version, files: fileIds });
      return { projectId: event.projectId, requestId: event.requestId, designId: id, version, reused: false };
    });
  }
  async function open(event, actor) {
    await access(event, actor);
    const row = await record(event);
    const revision = row?.history.find(item => item.version === event.version);
    const item = revision?.files.find(file => file.id === event.fileId);
    check(item, 'NO_ACCESS', '该版本没有此设计附件。');
    const file = await get(FILES, item.id);
    check(file?.projectId === event.projectId && file.recordId === row.id && file.boundVersion === revision.version &&
      Number.isSafeInteger(event.part) && event.part >= 0 && event.part < file.next,
    'NO_ACCESS', '该设计附件或分段不可查看。');
    const chunk = await get(PARTS, key('dp', item.id, event.part));
    check(chunk?.fileId === item.id && chunk.part === event.part, 'DESIGN_FILE_UNAVAILABLE', '设计附件暂时不可读取。');
    await access(event, actor);
    return { projectId: event.projectId, designId: row.id, version: revision.version, fileId: item.id,
      name: item.name, bytes: item.bytes, part: event.part, count: file.next, base64: chunk.base64 };
  }
  return { getDesigns: list, getDesignReceipt: receipt, putDesignFile: putFile, saveDesign: save, getDesignFile: open };
}
module.exports = { createDesignService };
