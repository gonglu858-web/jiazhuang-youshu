const cloud = require('wx-server-sdk');
const { createService, APPID } = require('./service');
const { readTrialReport } = require('./site-media-access');
const s = require('./spec');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

function requireFact(value) {
  if (!value) throw new Error('条件与本批不符');
}
const epochFor = { open: 18, report: 18, review: 19, assign: 20, workerTasks: 21 };
const roleFor = { open: '负责人', close: '负责人', report: '师傅', review: '管家', assign: '管家',
  managerTasks: '管家', workerTasks: '师傅' };
const detailActions = ['detail', 'review', 'assign'];

async function handle(event) {
  let action = 'invalid';
  try {
    const ctx = cloud.getWXContext();
    requireFact((process.env.TCB_ENV || process.env.SCF_NAMESPACE) === s.env && ctx?.ENV === s.env && ctx.APPID === APPID);
    const req = event?.request;
    requireFact(req && typeof req === 'object' && !Array.isArray(req) &&
      !['projectId', 'action', 'issueId'].some(key => Object.hasOwn(event, key)) && req.projectId === s.projectId);
    requireFact(['context','detail', ...Object.keys(roleFor)].includes(req.action));
    action = req.action;
    const withIssue = detailActions.includes(action);
    const keys = withIssue ? ['projectId','action','issueId'] : ['projectId','action'];
    requireFact(Object.keys(req).length === keys.length && keys.every(k => Object.hasOwn(req,k)));
    if (withIssue) requireFact(/^is_[a-zA-Z0-9_-]{1,157}$/.test(req.issueId));
    const db = cloud.database({ throwOnNotFound: false });
    const get = async (name, id, source = db) => {
      const { data } = await source.collection(name).doc(id).get();
      return Array.isArray(data) ? data[0] : data;
    };
    // Recheck on the transaction snapshot before the existing service mutates any document.
    async function access(source) {
      const reader = createService(source, { managerInboxReadsOnly: true });
      const actor = await reader.registeredActor(ctx);
      const { project, member } = await reader.projectAccess(s.projectId, actor);
      if (action === 'close') {
        requireFact(actor.isAdmin && project.issueWriteMode === 'ready');
        return { actor, project, role: '负责人' };
      }
      requireFact(project.scheduleWriteMode === 'maintenance' && project.scheduleSchemaVersion === 1 &&
        project.scheduleEpoch === 5 && project.issueSchemaVersion === 1 &&
        Number.isInteger(project.issueEpoch) && project.issueEpoch >= 18 && project.issueEpoch <= 21 &&
        project.issueWriteMode === (action === 'open' ? 'maintenance' : 'ready'));
      if (Object.hasOwn(epochFor, action)) requireFact(project.issueEpoch === epochFor[action]);
      if (action === 'open') {
        requireFact(actor.isAdmin);
        return { actor, project, role: '负责人' };
      }
      const original = await get('issue_rectifications', s.evidence + ':r1', source);
      requireFact(original?.projectId === s.projectId && original.issueId === s.evidence &&
        original.round === 1 && original.status === 'accepted' && original.workerUserId !== original.assignedByUserId);
      requireFact(member?.projectId === s.projectId && member.userId === actor.user._id &&
        member.status === 'active' && Array.isArray(member.roles));
      const worker = original.workerUserId;
      const manager = original.assignedByUserId;
      const workerMember = await reader.projectAccess(s.projectId, { user: { _id: worker }, isAdmin: false });
      requireFact(workerMember.member?.userId === worker && workerMember.member.projectId === s.projectId &&
        Array.isArray(workerMember.member.roles) && workerMember.member.roles.includes('师傅') &&
        Array.isArray(workerMember.member.trades) && workerMember.member.trades.includes('泥瓦'));
      const role = actor.user._id === worker && member.roles.includes('师傅') ? '师傅' :
        actor.user._id === manager && member.roles.includes('管家') ? '管家' : '';
      requireFact(role && (!roleFor[action] || role === roleFor[action]));
      const trial = { reportRequestId: s.reportId, workerUserId: worker, scheduleEpoch: 5 };
      const { issue, receipt } = await readTrialReport(get, s.projectId, trial, source);
      if (project.issueEpoch === 18) requireFact(!receipt);
      else requireFact(issue && issue.title === s.title && issue.location === s.location &&
        issue.description === s.description && issue.version === project.issueEpoch - 18 &&
        ![s.kitchen,s.wall].includes(issue._id));
      if (withIssue) {
        requireFact(issue && issue._id === req.issueId);
        if (role === '师傅') requireFact(project.issueEpoch === 21);
      }
      return { actor, project, role, worker, trial, issue, manager };
    }
    const state = await access(db);
    const { actor, role, trial, issue } = state;
    const guarded = { command: db.command, collection: name => db.collection(name),
      runTransaction: work => db.runTransaction(async tx => {
        const live = await access(tx);
        requireFact(live.role === role && live.worker === state.worker && live.manager === state.manager);
        return work(tx);
      }) };
    const service = createService(guarded, { textHandoffTrial: true,
      siteMediaConfig: { rectificationProjectId: s.projectId, rectificationTrial: trial } });
    const base = { projectId: s.projectId };
    if (action === 'open' || action === 'close') {
      const result = await service.setMode({ ...base, mode: action === 'open' ? 'ready' : 'maintenance' }, actor);
      return { ok: true, mode: result.issueWriteMode };
    }
    if (action === 'context') return { ok: true, role };
    if (action === 'managerTasks' || action === 'workerTasks') {
      const body = action === 'managerTasks'
        ? await createService(db, { managerInboxReadsOnly: true }).listManagerTasks(base, actor)
        : await service.workerTasks(base, actor);
      requireFact(body.nextBeforeId === null);
      const expected = action === 'workerTasks' ? [issue._id] : [s.kitchen, s.wall];
      if (action === 'managerTasks' && issue && issue.version < 3) expected.push(issue._id);
      requireFact(body.tasks.length === expected.length && expected.every(id => body.tasks.some(row => row.id === id)));
      if (action === 'managerTasks') {
        requireFact(body.tasks.find(r => r.id === s.kitchen).kind === 'review' &&
          body.tasks.find(r => r.id === s.wall).kind === 'assign');
      }
      const latest = await access(db);
      requireFact(latest.project.issueEpoch === state.project.issueEpoch);
      return { ok: true, tasks: body.tasks, target: issue?._id || '' };
    }
    if (action === 'detail') {
      const body = await service.detail({ ...base, issueId: issue._id }, actor);
      const latest = await access(db);
      requireFact(body.issue.version === issue.version && latest.issue?.version === issue.version);
      const result = { id: issue._id, title: issue.title, location: issue.location, version: issue.version, role };
      if (role === '师傅') {
        const row = body.rectifications.find(r => r.round === 1 && r.mine && r.status === 'assigned');
        requireFact(row && row.requirements === s.requirements && row.dueAt === s.dueAt);
        Object.assign(result, { round: row.round, requirements: row.requirements, dueAt: row.dueAt });
      }
      return { ok: true, detail: result };
    }
    let result;
    if (action === 'report') result = await service.report({ ...base, requestId: s.reportId,
      title: s.title, location: s.location, description: s.description }, actor);
    if (action === 'review') result = await service.review({ ...base, issueId: issue._id, expectedVersion: 1,
      requestId: s.reviewId, outcome: 'need_fix', note: s.note, basis: s.basis }, actor);
    if (action === 'assign') result = await service.assign({ ...base, issueId: issue._id, expectedVersion: 2,
      requestId: s.assignId, requirements: s.requirements, dueAt: s.dueAt, workerUserId: state.worker }, actor);
    requireFact(result?.version === epochFor[action] - 17 && (action === 'report' || result.issueId === issue._id));
    return { ok: true, issueId: result.issueId, version: result.version };
  } catch (error) {
    console.warn('C_TEXT_HANDOFF_STOP', action);
    return { ok: false, message: '本次操作未能核实，请停在原页并反馈。' };
  }
}

exports.main = async event => {
  const result = await handle(event);
  if (result.ok) {
    console.info('C_TEXT_HANDOFF_OK', event.request.action,
      result.version ?? result.detail?.version ?? result.tasks?.length ?? result.mode ?? result.role);
  }
  return result;
};
