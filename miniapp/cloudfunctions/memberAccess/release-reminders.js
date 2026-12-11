'use strict';

const { beijing } = require('./release-tasks');
const { ordinaryStages, releaseProjects, releaseMode } = require('./site-media-access');

const labels = { rectification:'问题整改', stage:'阶段待验收', material:'材料待确认', invite:'成员邀请', daily:'施工记录逾期' };
function createReminders({ config, envId, appId, hash, check, now, get, add, update, transaction,
  registeredActor, currentAccess, tasks, send }) {
  const settings = config.release?.notifications;
  const enabled = () => config.enabled === true && config.envId === envId && settings?.enabled === true &&
    ['developer','trial','formal'].includes(settings.state) && typeof send === 'function';
  function choices(roles) {
    if (!enabled()) return [];
    return Object.entries(labels).flatMap(([kind,title]) => {
      if (roles && kind!=='invite' && !roles.includes(['stage','material'].includes(kind)?'主业主':'师傅')) return [];
      const spec = settings.templates?.[kind];
      if ((settings.state==='formal' && /^synthetic-/i.test(spec?.id)) ||
          !/^[a-zA-Z0-9_-]{10,100}$/.test(spec?.id || '') || !/^thing[1-9]\d*$/.test(spec.field || '')) return [];
      return [{kind,title,templateId:spec.id}];
    });
  }
  const key = (...parts) => 'rm_' + hash(JSON.stringify(parts)).slice(0,40);
  const grants = 'release_reminder_grants', history = 'release_reminder_history';
  const grantId = (projectId,userId,kind) => key(projectId,userId,kind);
  async function consent(event,actor) {
    const { projectId,kind,templateId,accepted,requestId } = event;
    const spec = choices().find(item=>item.kind===kind && item.templateId===templateId);
    check(spec && typeof accepted==='boolean' && typeof requestId==='string' && /^[\w-]{8,100}$/.test(requestId),
      'BAD_INPUT','请核对提醒类别和授权结果。');
    const userId = actor.user._id;
    return transaction(async tx=>{
      const {project,member}=await currentAccess(projectId,actor,tx);
      check(member?.status==='active' && releaseMode(config,project)==='active' && project.status==='active' &&
        project.scheduleWriteMode==='ready','NO_ACCESS','项目暂不可订阅。');
      check(choices(member.roles).some(item=>item.kind===kind),'NO_ACCESS','当前岗位不适用此提醒。');
      const id = grantId(projectId,userId,kind), receipt = key(id,requestId);
      if (await get(history,receipt,tx)) return { registered:true };
      const data = {projectId,userId,memberVersion:member.version,kind,templateId,accepted,updatedAt:now().toISOString()};
      if (await get(grants,id,tx)) await update(grants,id,data,tx);
      else await add(grants,{_id:id,...data},tx);
      await add(history,{_id:receipt,projectId,userId,kind,type:'choice',accepted,at:data.updatedAt},tx);
      return { registered:true };
    });
  }
  // 只用服务端当前任务和登记身份，不接受客户端指定接收人、页面、正文或发送时刻。
  async function deliver(actor,projectId,task,spec,period) {
    const userId = actor.user._id, id = grantId(projectId,userId,spec.kind);
    const receipt = key(task.key,period);
    const claimed = await transaction(async tx=>{
      const {project,member} = await currentAccess(projectId,actor,tx);
      const permit = await get(grants,id,tx);
      if (!permit?.accepted || permit.templateId!==spec.templateId || permit.userId!==userId ||
        permit.projectId!==projectId || member?.status!=='active' || member.version!==permit.memberVersion ||
        project.status!=='active' || project.scheduleWriteMode!=='ready' || releaseMode(config,project)!=='active' ||
        await get(history,receipt,tx)) return false;
      await add(history,{_id:receipt,projectId,userId,kind:spec.kind,period,type:'claimed',at:now().toISOString()},tx);
      await update(grants,id,{accepted:false},tx);
      return true;
    });
    if (!claimed) return;
    let status = 'unknown';
    try {
      const live = await tasks.list(projectId,actor);
      if (!live.tasks.some(row=>row.key===task.key) || period!=='created' && period!==live.date) status='obsolete';
      else {
        const response = await send({touser:actor.user.openid,templateId:spec.templateId,
          page:'pages/home/home?projectId='+encodeURIComponent(projectId)+'&task='+task.key,
          miniprogramState:settings.state,lang:'zh_CN',
          data:{[settings.templates[spec.kind].field]:{value:spec.title+'，请查看待办'}}});
        status = (response?.errCode ?? response?.errcode)===0 ? 'sent' : 'rejected';
      }
    } catch { /* 结果未知时保留发送占位，不重复投递。 */ }
    await update(history,receipt,{type:status});
  }
  async function run(projectId,kind,match) {
    if (!enabled() || !releaseProjects(config).some(p=>p.id===projectId && p.mode==='active')) return;
    const clock = beijing(now());
    for (const spec of choices()) {
      if (kind ? kind!==spec.kind : !['daily','rectification'].includes(spec.kind) ||
          clock.hour < (spec.kind==='daily'?17:8)) continue;
      const recipients = await tasks.all(grants,{projectId,kind:spec.kind,accepted:true,templateId:spec.templateId});
      for (const grant of recipients) {
        try {
          const user = await get('users',grant.userId);
          const actor = await registeredActor({APPID:appId,OPENID:user?.openid,ENV:envId});
          if (actor.user._id!==grant.userId) continue;
          const live = await tasks.list(projectId,actor);
          for (const row of live.tasks) {
            const type = row.kind==='transfer'?'invite':row.kind;
            if (type!==spec.kind || kind && !match(row) || type==='stage' && !row.review ||
                type==='material' && !row.confirm || !kind && type==='rectification' &&
                ![clock.tomorrow,clock.day].includes(row.dueAt)) continue;
            await deliver(actor,projectId,row,spec,kind?'created':clock.day);
          }
        } catch { /* 一个账号失权或读取失败不阻断其他成员。 */ }
      }
    }
  }
  async function after(event,result) {
    if (!enabled()) return;
    const {action,projectId,operation} = event;
    if (action==='release:applyInvitation') {
      const invitation = await get('invitations',result.invitationId);
      if (invitation?.channel==='release') await run(invitation.projectId,'invite',row=>row.id===invitation._id);
    } else if (action==='release:requestOwnerChange') {
      await run(projectId,'invite',row=>row.kind==='transfer');
    } else if (action==='release:assignRectification') {
      await run(projectId,'rectification',row=>row.id===event.issueId && row.version===result.version);
    } else if (action==='release:saveMaterialBatch') {
      await run(projectId,'material',row=>row.id===result.batchId && row.version===result.version);
    } else if (operation==='submit' && /^release:save\w+Acceptance$/.test(action)) {
      const prefix = action.slice('release:save'.length,-'Acceptance'.length).toLowerCase();
      await run(projectId,'stage',row=>ordinaryStages.get(row.id)?.prefix===prefix && row.version===result.version);
    }
  }
  async function tick() {
    if (!enabled()) return;
    for (const project of releaseProjects(config)) if (project.mode==='active') await run(project.id);
  }
  return {choices,consent,after,tick};
}
module.exports={createReminders};
