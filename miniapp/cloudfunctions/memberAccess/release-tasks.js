'use strict';

const { ordinaryStages, releaseMode } = require('./site-media-access');
const { stageEntry } = require('./stage-service');
const extra = require('./extra-work');
const material = require('./material-batch');

function beijing(date) {
  const local = new Date(date.getTime() + 8 * 3600000);
  return { day: local.toISOString().slice(0,10), hour: local.getUTCHours(),
    tomorrow: new Date(local.getTime() + 86400000).toISOString().slice(0,10) };
}

// 待办来自现行业务记录。仅投影定位字段和岗位可见的标题，不返回原始业务行。
function createTasks({ config, currentAccess, check, now, findPage, hash }) {
  async function all(name, where) {
    const rows = [];
    for (;;) {
      const part = await findPage(name, where, { orderBy: [{ field:'_id', direction:'asc' }], skip:rows.length, limit:50 });
      rows.push(...part);
      if (part.length < 50) return rows;
    }
  }
  async function list(projectId, actor) {
    const { project, member } = await currentAccess(projectId, actor);
    const userId = actor.user._id;
    const live = p => releaseMode(config,p) === 'active' && p.status === 'active' && p.scheduleWriteMode === 'ready';
    const clock = beijing(now());
    const tasks = [];
    const result = { projectId, actorUserId:userId, date:clock.day, tasks };
    if (member?.status !== 'active') return result;
    const completed = project.status==='completed' && releaseMode(config,project)==='active' && project.aftercareWriteMode==='ready';
    if (!live(project) && !completed) return result;
    const roles = extra.roles(member,project,userId);
    const manager = roles.includes('管家'), worker = roles.includes('师傅'), owner = roles.includes('主业主');
    const lead = actor.isAdmin && project.ownerUserId === userId;
    const add = (kind,id,version,title,details={}) => {
      const key = hash(JSON.stringify([projectId,userId,kind,id,version,details.workerOnly,details.date,details.correctionId]));
      tasks.push({ key,kind,id,version,title,...details });
    };
    const rows = (name, enabled, where={}) => enabled ? all(name,{projectId,...where}) : [];
    if (completed) {
      for (const row of await rows('warranty_records', manager || owner)) {
        if (manager && row.status==='checking' || owner && row.status==='working')
          add('warranty',row._id,row.version,(row.status==='checking'?'跟进报修':'确认处理结果')+' · '+row.form.title);
      }
      const current=await currentAccess(projectId,actor);
      check(current.project.status==='completed' && current.project.aftercareWriteMode==='ready' &&
        current.member?.status==='active' && current.member.version===member.version &&
        current.project.primaryOwnerUserId===project.primaryOwnerUserId,'NO_ACCESS','售后资格已变化。');
      return result;
    }
    const [issues, assigned, materials, changes, invites, schedules, reports, corrections] = await Promise.all([
      rows('issues',manager || owner), rows('issue_rectifications',worker,{workerUserId:userId,status:'assigned'}),
      rows('material_batches',manager || owner), rows('extra_work',manager || owner || worker,
        !manager && !owner ? {workerId:userId} : {}),
      rows('invitations',manager || lead,{channel:'release',status:'requested'}),
      rows('schedules',worker,{status:'active',workerUserId:userId}),
      rows('site_records',worker,{kind:'worker',date:clock.day}),
      rows('site_records',manager && project.siteRecordWriteMode==='ready',{correctionPending:true})
    ]);
    for (const row of invites) if ((row.role === '管家' ? lead && !project.managerUserId : manager) &&
        Date.parse(row.expiresAt) > now().getTime()) add('invite',row._id,row.version,'核准加入 · '+row.role);
    const offer = project.ownerChange;
    if (offer?.target === userId && offer.memberVersion === member.version && Date.parse(offer.expiresAt)>now().getTime())
      add('transfer',offer.id,member.version,'接受主业主邀请');
    if (project.issueWriteMode === 'ready') {
      for (const row of issues) {
        if (manager && (row.status === 'checking' || row.reviewOutcome === 'rectification_returned' && row.status === 'rectifying'))
          add('issue',row._id,row.version,'检查或派工 · '+row.title);
        if (owner && row.status === 'awaiting_owner')
          add('issue',row._id,row.version,(!row.currentRound ? '核对说明' : '验收整改')+' · '+row.title);
      }
      if (assigned.length) {
        const byId = new Map((worker && !manager && !owner ? await all('issues',{projectId,status:'rectifying'}) : issues)
          .map(row=>[row._id,row]));
        for (const row of assigned) {
          const issue = byId.get(row.issueId);
          if (issue?.status === 'rectifying' && issue.currentRound === row.round)
            add('rectification',row.issueId,issue.version,'整改 · '+issue.title,{dueAt:row.dueAt});
        }
      }
    }
    for (const row of materials) {
      const actions = material.actions(row,roles,true);
      if (actions.confirm || actions.resubmit || actions.supplement) add('material',row._id,row.version,
        (actions.confirm ? '确认材料' : actions.supplement ? '补拍材料' : '处理材料异议')+' · '+row.form.name,
        {confirm:!!actions.confirm});
    }
    for (const row of changes) {
      const ops = extra.actions(row,roles,userId,true);
      const job = ops.includes('apply');
      if (job || ['approve','accept','acceptCancel','acceptSettlement','submit','arrangeAgain'].some(op=>ops.includes(op)) ||
          row.status==='approved' && ops.includes('assign') || row.status==='rejected' && ops.includes('revise'))
        add('extra',row.id,row.version,(job?'施工任务':extra.statuses[row.status])+' · '+row.proposal.name,{workerOnly:job});
    }
    for (const row of corrections) if (row.pendingCorrectionId)
      add('correction',row._id,row.mediaVersion || 0,'确认影像更正 · '+row.date+' · '+row.location,
        {recordKind:row.kind,correctionId:row.pendingCorrectionId});
    const today = schedules.filter(row=>row.startDate<=clock.day && row.endDate>=clock.day &&
      !row.restDays?.includes(clock.day) && member.trades.includes(row.trade));
    for (const row of today) if (project.siteRecordWriteMode==='ready' &&
        !reports.some(r=>r.scheduleId===row._id && r.authorUserId===userId))
      add('daily',row._id,row.version,row.trade+(clock.hour>=17?' · 今日报工已逾期':' · 今日待报工'),{date:clock.day});
    const entries = extra.stages.map(name=>stageEntry(project,member,userId,project.issueWriteMode==='ready',name));
    extra.stages.forEach((name,index)=>{
      const state = entries[index];
      const version = project[ordinaryStages.get(name).prefix+'Version'] || 0;
      if (state==='apply' && !schedules.some(row=>row.stage===name && row.startDate<=clock.day)) return;
      if (name==='竣工验收与交付' && !version && !entries.slice(0,index).every(s=>s==='result')) return;
      const label = { apply:'完工申请', reapply:'重新申请', inspect:'现场检查', arrange:'安排返工', review:'待验收' }[state];
      if (label) add('stage',name,version,name+' · '+label,{review:state==='review'});
    });
    const latest = await currentAccess(projectId,actor);
    check(live(latest.project) && latest.member?.status==='active' && latest.member.version===member.version &&
      latest.project.primaryOwnerUserId===project.primaryOwnerUserId && latest.project.managerUserId===project.managerUserId &&
      JSON.stringify(latest.member.roles)===JSON.stringify(member.roles) &&
      JSON.stringify(latest.member.trades)===JSON.stringify(member.trades) && beijing(now()).day===clock.day,
      'NO_ACCESS','项目资格或业务日期已变化，请重新读取。');
    return result;
  }
  return { list, all };
}
module.exports = { createTasks, beijing };
