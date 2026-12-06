// Only this file is the event entry. The previous trial supplies the manager/receipt/history checks.
const original = require('./original');
const cloud = require('wx-server-sdk');
const { createService, APPID } = require('./service');
const { createHash } = require('crypto');
const s = require('./spec');
const target = 'is_0000000000000000000000000000000c';

function requireMatch(ok) {
  if (!ok) throw Error('原题或本批状态不符');
}

async function openWindow(ctx) {
  const db = cloud.database({ throwOnNotFound: false });
  const actor = await createService(db, { managerInboxReadsOnly: true }).registeredActor(ctx);
  requireMatch(actor.isAdmin);
  const guarded = {
    command: db.command, collection: name => db.collection(name),
    runTransaction: work => db.runTransaction(async tx => {
      const read = async (name, id) => {
        const {data} = await tx.collection(name).doc(id).get();
        return Array.isArray(data) ? data[0] : data;
      };
      const project = await read('projects', s.projectId);
      requireMatch(project?.issueWriteMode === 'maintenance' && project.issueEpoch === 24 &&
        project.issueSchemaVersion === 1 && project.scheduleWriteMode === 'maintenance' &&
        project.scheduleEpoch === 5 && project.scheduleSchemaVersion === 1);
      const issue = await read('issues', target);
      requireMatch(issue?.projectId === s.projectId && issue.version === 3 && issue.status === 'checking' &&
        issue.reviewOutcome === 'rejected' && !issue.currentRound && issue.title === s.title &&
        issue.location === s.location && issue.reporterUserId === project.primaryOwnerUserId);
      const anchor = await read('issue_rectifications', s.evidence + ':r1');
      requireMatch(anchor?.projectId === s.projectId && anchor.status === 'accepted' &&
        anchor.decision?.decidedByUserId === project.primaryOwnerUserId && anchor.assignedByUserId &&
        anchor.assignedByUserId !== project.primaryOwnerUserId);
      const receipt = (user, id) => read('issue_receipts', 'ir_' + createHash('sha256')
        .update([s.projectId, user, id].join(':')).digest('hex').slice(0, 40));
      const objection = await receipt(project.primaryOwnerUserId, s.rejectId);
      requireMatch(objection?.result?.issueId === target && objection.result.version === 3 &&
        objection.payload?.decision === 'reject' && objection.payload.reason === s.reason);
      requireMatch(!await receipt(anchor.assignedByUserId, s.recheckId));
      return work(tx);
    })
  };
  const modeService = createService(guarded, {textHandoffTrial:true});
  const result = await modeService.setMode({projectId:s.projectId, mode:'ready'}, actor);
  console.info('C_EXPLANATION_OK', 'open', result.issueWriteMode);
  return {ok:true, mode:result.issueWriteMode};
}

exports.main = async event => {
  try {
    const ctx = cloud.getWXContext(), req = event?.request;
    requireMatch((process.env.TCB_ENV || process.env.SCF_NAMESPACE) === s.env && ctx.ENV === s.env &&
      ctx.APPID === APPID && req?.projectId === s.projectId &&
      !['action','projectId','issueId'].some(k => Object.hasOwn(event, k)));
    const targeted = req.action === 'detail3' || req.action === 'recheck';
    requireMatch(['open','close','managerTasks','detail3','recheck'].includes(req.action) &&
      Object.keys(req).length === (targeted ? 3 : 2) && (!targeted || req.issueId === target));
    if (req.action === 'open') return await openWindow(ctx);
    const result = await original.main(event);
    if (result.ok && req.action === 'managerTasks') {
      requireMatch(result.target === target && [3,4].includes(result.version));
    }
    return result;
  } catch {
    console.warn('C_EXPLANATION_STOP');
    return {ok:false, message:'本次操作未能核实，请停在原页并反馈。'};
  }
};
