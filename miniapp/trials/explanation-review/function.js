const cloud = require('wx-server-sdk');
const { createHash } = require('crypto');
const { createService, APPID } = require('./service');
const s = require('./spec');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const writes = {
  report: { version: 0, role: '主业主', method: 'report', action: 'reportIssue',
    fields: { requestId: s.reportId, title: s.title, location: s.location, description: s.description } },
  explain: { version: 1, role: '管家', method: 'review', action: 'reviewIssue',
    fields: { requestId: s.explainId, outcome: 'no_fix', note: s.note, basis: s.basis } },
  reject: { version: 2, role: '主业主', method: 'confirm', action: 'confirmIssueExplanation',
    fields: { requestId: s.rejectId, decision: 'reject', reason: s.reason } },
  recheck: { version: 3, role: '管家', method: 'review', action: 'reviewIssue',
    fields: { requestId: s.recheckId, outcome: 'need_fix', note: s.newNote, basis: s.newBasis } }
};
const details = { detail1: 1, detail2: 2, detail3: 3 };
const actions = ['open', 'close', 'context', 'managerTasks', 'ownerTasks', ...Object.keys(details), ...Object.keys(writes)];
const base = { projectId: s.projectId };
function expect(condition) {
  if (!condition) throw Error('试件状态不符');
}
async function read(source, collection, id) {
  const { data } = await source.collection(collection).doc(id).get();
  return Array.isArray(data) ? data[0] : data;
}
function receiptId(owner, requestId) {
  return 'ir_' + createHash('sha256').update([s.projectId, owner, requestId].join(':')).digest('hex').slice(0, 40);
}

async function handle(event) {
  const ctx = cloud.getWXContext();
  expect((process.env.TCB_ENV || process.env.SCF_NAMESPACE) === s.env && ctx.ENV === s.env && ctx.APPID === APPID);
  const req = event?.request;
  expect(req && !['action', 'projectId', 'issueId'].some(k => Object.hasOwn(event, k)) &&
    req.projectId === s.projectId && actions.includes(req.action));
  const action = req.action;
  const write = writes[action];
  const detailVersion = details[action];
  const targeted = !!detailVersion || !!(write && write.version > 0);
  expect(Object.keys(req).length === (targeted ? 3 : 2) && (!targeted || /^is_[a-zA-Z0-9_-]{1,157}$/.test(req.issueId)));
  const db = cloud.database({ throwOnNotFound: false });
  let objectionHistoryId;

  async function state(source) {
    const reader = createService(source, { managerInboxReadsOnly: true });
    const actor = await reader.registeredActor(ctx);
    const { project, member } = await reader.projectAccess(s.projectId, actor);
    expect(project.status === 'active' && project.scope === 'identity-test');
    if (action === 'close') {
      expect(actor.isAdmin && project.issueWriteMode === 'ready');
      return { actor };
    }
    const version = project.issueEpoch - 21;
    expect(project.scheduleWriteMode === 'maintenance' && project.scheduleEpoch === 5 && project.scheduleSchemaVersion === 1 &&
      project.issueSchemaVersion === 1 && Number.isInteger(project.issueEpoch) && version >= 0 && version <= 4 &&
      project.issueWriteMode === (action === 'open' ? 'maintenance' : 'ready'));
    const anchor = await read(source, 'issue_rectifications', s.evidence + ':r1');
    const owner = project.primaryOwnerUserId;
    const manager = anchor?.assignedByUserId;
    expect(anchor?.projectId === s.projectId && anchor.issueId === s.evidence && anchor.round === 1 &&
      anchor.status === 'accepted' && anchor.decision?.decision === 'accept' &&
      owner && anchor.decision.decidedByUserId === owner && manager && manager !== owner);
    if (action === 'open') {
      expect(actor.isAdmin && version === 0);
      return { actor };
    }
    expect(member?.status === 'active' && member.projectId === s.projectId && member.userId === actor.user._id);
    const role = actor.user._id === owner && member.roles.includes('主业主') ? '主业主' :
      actor.user._id === manager && member.roles.includes('管家') ? '管家' : '';
    expect(role);
    const receipt = await read(source, 'issue_receipts', receiptId(owner, s.reportId));
    let issue;
    if (version === 0) expect(!receipt);
    else {
      expect(receipt?.projectId === s.projectId && receipt.requestId === s.reportId && receipt.ownerUserId === owner &&
        receipt.action === 'reportIssue' && receipt.result?.version === 1 &&
        receipt.payload?.title === s.title && receipt.payload.description === s.description && receipt.payload.location === s.location);
      issue = await read(source, 'issues', receipt.result.issueId);
      expect(issue?.projectId === s.projectId && issue._id === receipt.result.issueId && issue.version === version &&
        issue.reporterUserId === owner && issue.reporterRole === '主业主' && !issue.currentRound &&
        ![s.kitchen, s.wall, s.hall].includes(issue._id) && issue.title === s.title &&
        issue.location === s.location && issue.description === s.description &&
        issue.status === (version === 2 ? 'awaiting_owner' : 'checking') &&
        issue.reviewOutcome === [null, null, 'no_fix', 'rejected', 'need_fix'][version]);
    }
    if (targeted) expect(issue && issue._id === req.issueId);
    if (write) {
      expect(write.version === version && write.role === role);
      if (action === 'reject') {
        expect(issue.explanation?.version === 2 && issue.explanation.note === s.note && issue.explanation.basis === s.basis);
      }
      if (action === 'recheck') {
        const previous = await read(source, 'issue_receipts', receiptId(owner, s.rejectId));
        expect(previous?.projectId === s.projectId && previous.ownerUserId === owner &&
          previous.action === 'confirmIssueExplanation' && previous.result?.issueId === issue._id &&
          previous.result.version === 3 && previous.payload?.decision === 'reject' && previous.payload.reason === s.reason);
        let row;
        if (source === db) {
          const result = await db.collection('issue_history').where({ issueId: issue._id, version: 3 }).limit(2).get();
          expect(result.data.length === 1);
          row = result.data[0];
          objectionHistoryId = row._id;
        } else {
          row = await read(source, 'issue_history', objectionHistoryId);
        }
        expect(row?.projectId === s.projectId && row.issueId === issue._id && row.version === 3 &&
          row.action === 'confirmIssueExplanation' && row.actorUserId === owner &&
          row.facts?.decision === 'reject' && row.facts.reason === s.reason);
      }
    }
    if (detailVersion) expect(detailVersion === version && role === (version === 2 ? '主业主' : '管家'));
    if (action === 'managerTasks') expect(role === '管家' && version >= 1);
    if (action === 'ownerTasks') expect(role === '主业主' && [2, 3].includes(version));
    return { actor, role, version, issue };
  }
  const first = await state(db);
  const input = write && { ...base, ...write.fields, ...(targeted ? { issueId: req.issueId, expectedVersion: write.version } : {}) };
  const admission = { projectId: s.projectId, async verify(tx, actual, actor, businessAction) {
    const live = await state(tx);
    expect(write && write.action === businessAction && actor.user._id === live.actor.user._id &&
      actual.projectId === s.projectId && Object.keys(actual).length === Object.keys(write.fields).length + (targeted ? 3 : 1) &&
      Object.entries(write.fields).every(([key, value]) => actual[key] === value));
    if (targeted) expect(actual.issueId === live.issue._id && actual.expectedVersion === live.version);
    expect(!(await read(tx, 'issue_receipts', receiptId(actor.user._id, write.fields.requestId))));
  } };
  const dbForMode = { command: db.command, collection: name => db.collection(name),
    runTransaction: work => db.runTransaction(async tx => { await state(tx); return work(tx); }) };
  const mode = action === 'open' || action === 'close';
  const service = createService(mode ? dbForMode : db, { explanationTrial: admission });
  if (mode) {
    const result = await service.setMode({ ...base, mode: action === 'open' ? 'ready' : 'maintenance' }, first.actor);
    return { ok: true, mode: result.issueWriteMode };
  }
  if (action === 'context') return { ok: true, role: first.role };
  if (write) {
    const result = await service[write.method](input, first.actor);
    expect(!result.recovered && result.version === write.version + 1 && (!targeted || result.issueId === req.issueId));
    return { ok: true, version: result.version, issueId: result.issueId };
  }
  const id = first.issue._id, version = first.version;
  let result;
  if (detailVersion) {
    const body = await service.detail({ ...base, issueId: id }, first.actor);
    const d = { id, version, role: first.role, title: body.issue.title, location: body.issue.location };
    expect(body.issue.version === version && body.issue.id === id);
    if (version === 2) {
      const explanation = body.issue.explanation;
      expect(explanation?.version === 2 && explanation.note === s.note && explanation.basis === s.basis);
      Object.assign(d, { note: explanation.note, basis: explanation.basis });
    }
    if (version === 3) {
      const row = body.history.find(h => h.version === 3 && h.action === 'confirmIssueExplanation');
      expect(row?.facts.decision === 'reject' && row.facts.reason === s.reason);
      d.reason = row.facts.reason;
    }
    result = { detail: d };
  } else {
    const manager = action === 'managerTasks';
    const page = await service[action](base, first.actor);
    const expected = new Map(manager ? [[s.kitchen, 'review'], [s.wall, 'assign']] : []);
    if (manager && version !== 2) expected.set(id, version === 4 ? 'assign' : 'review');
    if (!manager && version === 2) expected.set(id, 'explanation');
    expect(!page.nextBeforeId && page.tasks.length === expected.size &&
      page.tasks.every(row => expected.get(row.id) === row.kind && expected.delete(row.id)));
    result = { tasks: page.tasks, target: id, version };
  }
  const latest = await state(db);
  expect(latest.version === version && latest.issue._id === id && latest.role === first.role);
  return { ok: true, ...result };
}
exports.main = async event => {
  try {
    const result = await handle(event);
    console.info('C_EXPLANATION_OK', event.request.action, result.version ?? result.detail?.version ?? result.mode ?? result.role);
    return result;
  } catch {
    console.warn('C_EXPLANATION_STOP');
    return { ok: false, message: '本次操作未能核实，请停在原页并反馈。' };
  }
};
