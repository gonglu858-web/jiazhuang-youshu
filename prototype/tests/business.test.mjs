import test from 'node:test';
import assert from 'node:assert/strict';
import {seed,createFinalTrialState,applyAction,visibleProjects,dailyStatus,unresolved,migrateStageCatalog,migrateFinalChecklistPolicy,migrateStageAcceptancePolicy,migrateMediaPolicy,migrateTeamRolePolicy,migrateExtraPolicy,migrateWaterproofNodePolicy,dailyEvidenceReady,stageEvidenceReady,materialEvidenceReady,onsiteEvidenceCounts,pendingCounts,extraVisibleToActor,STAGE_TEMPLATES,WATERPROOF_NODE_TEMPLATES,finalStageBlockers,TODAY} from '../dist/model.mjs';

const owner={role:'owner'},keeper={role:'keeper'},worker={role:'worker',worker:'w1'},family={role:'family'},designer={role:'designer'},director={role:'director'};
const capturePhoto=(id=1)=>({key:`capture-photo-${id}`,name:`现场照片${id}.jpg`,kind:'image',source:'capture',timestamp:'2026-09-17 10:00'});
const capturePhotos=Array.from({length:3},(_,i)=>capturePhoto(i+1));
const captureVideo={key:'capture-video',name:'现场视频.mp4',kind:'video',source:'capture',timestamp:'2026-09-17 10:05'};
const uploadPhoto={key:'upload-photo',name:'相册照片.jpg',kind:'image',source:'upload',timestamp:'2026-09-17 10:10'};
const uploadVideo={key:'upload-video',name:'相册视频.mp4',kind:'video',source:'upload',timestamp:'2026-09-17 10:11'};
const materialEvidence=[...capturePhotos,captureVideo];
const act=(s,a,command,data={},pid='p1')=>applyAction(s,a,pid,command,data).state;
const dailyData=media=>({text:'完成管路铺设',location:'厨房',media});
const stageById=(s,id)=>s.projects[0].stages.find(stage=>stage.id===id);
const stageData=(s,id,media=capturePhotos)=>({id,note:'阶段已按清单完成',media,checks:stageById(s,id).checklist.map(item=>item.id)});
const stageRequestData=(id,media=capturePhotos)=>({id,note:'施工已经完成，申请管家验收',media});

test('第一次闭水从最近一次重新注水起算 72 小时，两次失败均保留', () => {
    const id = 'st-waterproof', end = 'first-end', start = 'first-start', hours = 72;
    let state = act(seed(),{role:'worker',worker:'w6'},'requestStageAcceptance',stageRequestData(id));
    const stage = () => stageById(state,id);
    const submit = () => act(state,keeper,'submitStage',stageData(state,id,[]));
    let serial = 0;
    function record(nodeId, minute, outcome, action='submitWaterproofNode', role=keeper) {
      const occurredAt = new Date(Date.UTC(2026,10,1,0,minute)).toISOString();
      const media = [1,2,3].map(() => capturePhoto(++serial));
      state = act(state,role,action,{id,nodeId,occurredAt,note:'现场记录',reason:'核实记录',outcome,media});
    }
    record(start,0);
    assert.throws(()=>record(end,60),/请选择/);
    record(end,60,'failed');
    const firstFailure = structuredClone(stage().waterproofNodes.at(-1));
    assert.throws(submit,/全部 4 个防水节点/);
    assert.throws(()=>record('backfill',61),/按顺序/);
    assert.throws(()=>record(end,10000,'passed','correctWaterproofNode'),/重新注水/);
    assert.throws(()=>record(end,59,null,'restartWaterproofTest'),/不能早于/);
    assert.throws(()=>record(end,120,null,'restartWaterproofTest',owner));
    record(end,120,null,'restartWaterproofTest');
    record(end,180,'failed');
    const secondFailure = structuredClone(stage().waterproofNodes.at(-1));
    record(end,300,null,'restartWaterproofTest');
    assert.throws(()=>record(start,181,null,'correctWaterproofNode'),/重新注水时间/);
    assert.throws(()=>record(end,300+hours*60-1,'passed'),new RegExp(hours+' 小时'));
    record(end,300+hours*60,'passed');
    record('backfill',5000); record('second-coat',5100);
    state = submit();
    assert.deepEqual(stage().waterproofFailures.map(f=>f.end),[firstFailure,secondFailure]);
    assert.equal(stage().submission.waterproof.firstHours,hours);
    assert.deepEqual(stage().media,stage().waterproofNodes[3].media);
    state = act(state,owner,'acceptStage',{id});
    assert.equal(stage().status,'passed');
});

test('旧闭水结束记录缺少结果时，从回填、送审到主业主通过均需重新核实', () => {
  const id='st-waterproof';
  let state=act(seed(),{role:'worker',worker:'w6'},'requestStageAcceptance',stageRequestData(id));
  for (const node of WATERPROOF_NODE_TEMPLATES) {
    state=act(state,keeper,'submitWaterproofNode',{id,nodeId:node.id,occurredAt:node.defaultTime,note:'现场记录',media:capturePhotos,outcome:'passed'});
  }
  const stage=stageById(state,id);
  delete stage.waterproofNodes[1].outcome;
  assert.throws(()=>act(state,keeper,'submitStage',stageData(state,id,[])),/全部 4 个防水节点/);
  stage.status='review';
  assert.throws(()=>act(state,owner,'acceptStage',{id}),/防水送审依据/);
  stage.status='applied';
  state=act(state,keeper,'correctWaterproofNode',{id,nodeId:'first-end',occurredAt:stage.waterproofNodes[1].occurredAt,note:'复核发现渗漏',reason:'核实旧结果',outcome:'failed',media:capturePhotos});
  state=act(state,keeper,'restartWaterproofTest',{id,nodeId:'first-end',occurredAt:'2026-09-20T09:00',note:'修复并重新注水',media:capturePhotos});
  const current=stageById(state,id);
  assert.equal(current.waterproofNodes.length,1);
  assert.deepEqual(current.waterproofFailures[0].subsequent,stage.waterproofNodes.slice(2));
  assert.deepEqual(current.waterproofFailures[0].end.revisions[0].media,capturePhotos);
});

test('防水最终提交复用第 4 节点最新三张，保留更正前照片与师傅原申请', () => {
  const id = 'st-waterproof';
  const photos = first => [first, first + 1, first + 2].map(capturePhoto);
  const workerPhotos = photos(100);
  let state = act(seed(), { role: 'worker', worker: 'w6' }, 'requestStageAcceptance', stageRequestData(id, workerPhotos));
  const times = ['2026-11-01T08:00', '2026-11-04T08:00', '2026-11-04T10:00', '2026-11-05T10:00'];
  for (const [index, node] of WATERPROOF_NODE_TEMPLATES.entries()) {
    state = act(state, keeper, 'submitWaterproofNode', {
      id, nodeId: node.id, occurredAt: times[index], outcome: node.id.endsWith('-end') ? 'passed' : undefined, note: node.name, media: photos(10 * index)
    });
  }
  const replacement = photos(50);
  state = act(state, keeper, 'correctWaterproofNode', {
    id, nodeId: 'second-coat', occurredAt: times[3], note: '防水层完整',
    reason: '补充关键部位', media: replacement
  });
  const checks = stageById(state, id).checklist.map(check => check.id);
  state = act(state, keeper, 'submitStage', { id, note: '最终检查完成', checks });
  const stage = stageById(state, id);
  assert.equal(stage.status, 'review');
  assert.deepEqual(stage.media, replacement);
  assert.deepEqual(stage.waterproofNodes[3].media, replacement);
  assert.deepEqual(stage.waterproofNodes[3].revisions[0].media, photos(30));
  for (let i = 0; i < 3; i++) assert.deepEqual(stage.waterproofNodes[i].media, photos(10 * i));
  assert.deepEqual(stage.applications[0].media, workerPhotos);
});
const extraData=(overrides={})=>({name:'厨房新增插座',location:'厨房',stage:'st1',reason:'业主新增需求',content:'增加两个五孔插座并调整线路',materialCost:'200',laborCost:'300',delayDays:'1',media:[capturePhoto(20)],...overrides});
const addExtra=(s,data=extraData())=>applyAction(s,keeper,'p1','addExtra',data);
const readyForFinal=()=>{
  const id='st-waterproof';
  let s=act(seed(),{role:'worker',worker:'w6'},'requestStageAcceptance',stageRequestData(id));
  for(const node of WATERPROOF_NODE_TEMPLATES){
    s=act(s,keeper,'submitWaterproofNode',{id,nodeId:node.id,occurredAt:node.defaultTime,note:node.name,
      media:capturePhotos,outcome:node.id==='first-end'?'passed':undefined});
  }
  for(const issue of s.projects[0].issues)issue.status='closed';
  s=act(s,keeper,'submitStage',stageData(s,id,[]));
  s=act(s,owner,'acceptStage',{id});
  const p=s.projects[0];
  for(const stage of p.stages)if(stage.id!=='st-final')stage.status='passed';
  for(const material of p.materials){material.status='confirmed';material.media=structuredClone(materialEvidence);}
  return s;
};

test('项目按成员隔离，负责人可查看所有项目',()=>{const s=seed();assert.equal(visibleProjects(s,director).length,2);for(const a of [owner,keeper,worker,family,designer]){assert.deepEqual(visibleProjects(s,a).map(p=>p.id),['p1']);assert.throws(()=>act(s,a,'reportIssue',{title:'X',location:'X',description:'X'},'p2'),/权限/);}});
test('家庭成员、设计师和施工人员不能执行主业主确认',()=>{const s=seed();for(const a of [family,designer,keeper,worker,director])for(const [action,id] of [['acceptIssue','i1'],['acceptStage','st1'],['acceptMaterial','m1']])assert.throws(()=>act(s,a,action,{id}),/身份/);assert.deepEqual(s,seed());});
test('仅施工日检查工种更新，停工和提前加入不催报',()=>{const p=seed().projects[0];assert.equal(dailyStatus(p,p.schedules[0]),'今日已更新');assert.equal(dailyStatus(p,p.schedules[1]),'未安排施工');p.schedules[0].excluded.push(TODAY);assert.equal(dailyStatus(p,p.schedules[0]),'未安排施工');});

test('施工日报用三张现场照片即可发布',()=>{let s=seed();s.projects[0].feed=[];s.projects[0].members.push({id:'w-extra',role:'worker',trade:'水电工',name:'补充师傅'});const before=s.projects[0].stages[0].status;s=act(s,{role:'worker',worker:'w-extra'},'publishDaily',dailyData(capturePhotos));assert.equal(dailyStatus(s.projects[0],s.projects[0].schedules[0]),'今日已更新');assert.equal(s.projects[0].stages[0].status,before);assert.equal(s.projects[0].feed[0].media.length,3);});
test('施工日报用一段现场视频即可发布',()=>{const s=act(seed(),worker,'publishDaily',dailyData([captureVideo]));assert.equal(s.projects[0].feed[0].media[0].kind,'video');});
test('施工日报只读取管家施工安排，忽略师傅提交的剩余工作和日期',()=>{const before=seed(),schedule=structuredClone(before.projects[0].schedules[0]);const s=act(before,worker,'publishDaily',{...dailyData([captureVideo]),remaining:'师傅尝试修改',expected:'2099-12-31'});assert.equal(s.projects[0].feed[0].remaining,schedule.remaining);assert.equal(s.projects[0].feed[0].expected,schedule.end);assert.deepEqual(s.projects[0].schedules[0],schedule);});
test('施工日报少于三张照片且没有视频时失败',()=>{const s=seed(),before=structuredClone(s);assert.throws(()=>act(s,worker,'publishDaily',dailyData(capturePhotos.slice(0,2))),/3 张照片/);assert.deepEqual(s,before);});
test('施工日报不能用相册上传资料代替现场拍摄',()=>{assert.throws(()=>act(seed(),worker,'publishDaily',dailyData([uploadVideo])),/现场拍摄/);});
test('现场证据计数只统计拍摄来源',()=>{assert.deepEqual(onsiteEvidenceCounts([...capturePhotos,captureVideo,uploadPhoto,uploadVideo]),{photos:3,videos:1});assert.equal(dailyEvidenceReady(capturePhotos),true);assert.equal(materialEvidenceReady(materialEvidence),true);});
test('管家可用三张现场照片或一段现场视频发布巡检',()=>{const data={stage:'st1',location:'厨房',text:'检查管线固定与施工进度'};let s=act(seed(),keeper,'publishKeeperProgress',{...data,media:capturePhotos});assert.equal(s.projects[0].feed[0].publisherRole,'keeper');assert.equal(s.projects[0].feed[0].stageName,'水电隐蔽工程');s=act(s,keeper,'publishKeeperProgress',{...data,media:[captureVideo]});assert.equal(s.projects[0].feed[0].recordType,'keeper-inspection');assert.throws(()=>act(s,keeper,'publishKeeperProgress',{...data,media:[uploadVideo]}),/现场拍摄/);});
test('管家巡检不计入师傅当天的施工更新',()=>{let s=seed(),p=s.projects[0],schedule=p.schedules[0];p.feed=[];assert.equal(dailyStatus(p,schedule),'今日待更新');s=act(s,keeper,'publishKeeperProgress',{stage:'st1',location:'主卫',text:'现场巡检',media:[captureVideo]});assert.equal(dailyStatus(s.projects[0],s.projects[0].schedules[0]),'今日待更新');s=act(s,worker,'publishDaily',dailyData([captureVideo]));assert.equal(dailyStatus(s.projects[0],s.projects[0].schedules[0]),'今日已更新');});

test('提出现场问题可不附媒体，也可使用上传资料',()=>{let s=act(seed(),family,'reportIssue',{title:'墙面异常',location:'客厅',description:'请管家检查',media:[]});assert.equal(s.projects[0].issues[0].media.length,0);s=act(s,family,'reportIssue',{title:'地面异常',location:'客厅',description:'附相册照片',media:[uploadPhoto,uploadVideo]});assert.equal(s.projects[0].issues[0].media[0].source,'upload');});
test('整改可用现场拍摄或上传资料，提交后直接交主业主',()=>{let s=seed();s=act(s,keeper,'assignIssue',{id:'i2',worker:'w1',deadline:'2026-09-17',note:'检查并补充固定'});s=act(s,worker,'submitRectification',{id:'i2',note:'已完成整改',media:[uploadPhoto]});assert.equal(s.projects[0].issues[1].status,'review');s=act(s,owner,'acceptIssue',{id:'i2'});assert.equal(s.projects[0].issues[1].status,'closed');assert.equal(s.projects[0].issues[1].history.length,4);});
test('整改没有照片或视频不能提交',()=>{const s=act(seed(),keeper,'assignIssue',{id:'i2',worker:'w1',deadline:TODAY,note:'处理'});assert.throws(()=>act(s,worker,'submitRectification',{id:'i2',note:'完成',media:[]}),/照片或一段视频/);});
test('无关师傅不能提交别人的整改',()=>{const s=act(seed(),keeper,'assignIssue',{id:'i2',worker:'w1',deadline:TODAY,note:'处理'});assert.throws(()=>act(s,{role:'worker',worker:'w2'},'submitRectification',{id:'i2',note:'完成',media:[uploadPhoto]}),/责任师傅/);});
test('整改不通过须填写原因，并回到管家检查保留历史',()=>{const s=seed();assert.throws(()=>act(s,owner,'rejectIssue',{id:'i1',note:''}),/原因/);const next=act(s,owner,'rejectIssue',{id:'i1',note:'位置仍不符合图纸'});assert.equal(next.projects[0].issues[0].status,'checking');assert.equal(next.projects[0].issues[0].history.length,4);});
test('无需整改说明仅在主业主认可后结束，有异议则继续跟进',()=>{let s=act(seed(),keeper,'explainIssue',{id:'i2',note:'检查依据示例'});assert.equal(s.projects[0].issues[1].status,'explanation');const declined=act(s,owner,'rejectIssue',{id:'i2',note:'希望再检查'});assert.equal(declined.projects[0].issues[1].status,'checking');s=act(s,owner,'acceptIssue',{id:'i2'});assert.equal(s.projects[0].issues[1].status,'acknowledged');});

test('待检查、整改中、待业主验收和待认可说明均阻止阶段通过',()=>{for(const status of ['checking','working','review','explanation']){const s=seed();s.projects[0].issues=s.projects[0].issues.slice(0,1);s.projects[0].issues[0].status=status;const before=structuredClone(s);assert.throws(()=>act(s,owner,'acceptStage',{id:'st1'}),/问题未处理结束/);assert.deepEqual(s,before);}});
test('全部问题结束后仍须主业主单独确认阶段',()=>{let s=seed();s=act(s,owner,'acceptIssue',{id:'i1'});s=act(s,keeper,'assignIssue',{id:'i2',worker:'w1',deadline:TODAY,note:'补充固定'});s=act(s,worker,'submitRectification',{id:'i2',note:'已完成整改',media:[uploadPhoto]});s=act(s,owner,'acceptIssue',{id:'i2'});s=act(s,owner,'acceptIssue',{id:'i3'});assert.equal(unresolved(s.projects[0],'st1').length,0);assert.equal(stageById(s,'st1').status,'review');s=act(s,owner,'acceptStage',{id:'st1'});assert.equal(stageById(s,'st1').status,'passed');});
test('仅本阶段问题阻止验收',()=>{const s=seed();s.projects[0].issues.forEach(i=>i.stage='st2');assert.equal(stageById(act(s,owner,'acceptStage',{id:'st1'}),'st1').status,'passed');});
test('对应工种师傅施工完成后须拍三张现场照片申请管家验收',()=>{const demolitionWorker={role:'worker',worker:'w5'},base=seed();assert.throws(()=>act(base,worker,'requestStageAcceptance',stageRequestData('st-demolition')),/该工种师傅/);assert.throws(()=>act(base,demolitionWorker,'requestStageAcceptance',stageRequestData('st-demolition',[uploadPhoto])),/现场拍摄/);assert.throws(()=>act(base,demolitionWorker,'requestStageAcceptance',stageRequestData('st-demolition',[captureVideo])),/3 张照片/);assert.throws(()=>act(base,demolitionWorker,'requestStageAcceptance',stageRequestData('st-demolition',capturePhotos.slice(0,2))),/3 张照片/);const s=act(base,demolitionWorker,'requestStageAcceptance',stageRequestData('st-demolition'));assert.equal(stageById(s,'st-demolition').status,'applied');assert.equal(stageById(s,'st-demolition').applications.length,1);assert.equal(stageById(s,'st-demolition').applications[0].photos,3);});
test('管家可退回师傅继续施工，师傅重新拍照申请验收',()=>{const demolitionWorker={role:'worker',worker:'w5'};let s=act(seed(),demolitionWorker,'requestStageAcceptance',stageRequestData('st-demolition'));s=act(s,keeper,'returnStageApplication',{id:'st-demolition',note:'门洞位置还需修整'});assert.equal(stageById(s,'st-demolition').status,'returned');assert.equal(stageById(s,'st-demolition').applications[0].outcome,'returned');s=act(s,demolitionWorker,'requestStageAcceptance',stageRequestData('st-demolition'));assert.equal(stageById(s,'st-demolition').status,'applied');assert.equal(stageById(s,'st-demolition').applications.length,2);});
test('管家检查全部清单并另拍三张现场照片后才能提交主业主',()=>{const demolitionWorker={role:'worker',worker:'w5'};let s=act(seed(),demolitionWorker,'requestStageAcceptance',stageRequestData('st-demolition')),complete=stageData(s,'st-demolition');assert.throws(()=>act(s,demolitionWorker,'submitStage',complete),/身份/);assert.throws(()=>act(s,keeper,'submitStage',{...complete,checks:[]}),/全部验收检查项/);assert.throws(()=>act(s,keeper,'submitStage',{...complete,media:[uploadPhoto]}),/现场拍摄/);assert.throws(()=>act(s,keeper,'submitStage',{...complete,media:[captureVideo]}),/3 张照片/);assert.throws(()=>act(s,keeper,'submitStage',{...complete,media:capturePhotos.slice(0,2)}),/3 张照片/);s=act(s,keeper,'submitStage',complete);assert.equal(stageById(s,'st-demolition').status,'review');assert.equal(stageById(s,'st-demolition').submission.photos,3);assert.equal(stageById(s,'st-demolition').applications[0].outcome,'submitted');});
test('主业主不通过普通阶段后，由管家安排师傅重新施工和申请',()=>{let s=act(seed(),owner,'rejectStage',{id:'st1',note:'需要补充施工'});s=act(s,keeper,'followupStage',{id:'st1',note:'安排水电师傅继续处理'});assert.equal(stageById(s,'st1').status,'returned');s=act(s,worker,'requestStageAcceptance',stageRequestData('st1'));assert.equal(stageById(s,'st1').status,'applied');});

test('旧演示中带问题通过的阶段恢复待验收并保留历史',()=>{const old=seed();delete old.stageAcceptancePolicy;const stage=old.projects[0].stages[0];stage.status='passed';stage.snapshots.push({by:'林女士',time:'旧时间',issues:[{id:'i1',title:'厨房插座位置偏低',status:'review'}]});stage.history.push({by:'林女士',time:'旧时间',text:'按旧规则通过'});const before=structuredClone(old),result=migrateStageAcceptancePolicy(old,'迁移时间');assert.equal(result.restoredStages,1);assert.equal(result.state.projects[0].stages[0].status,'review');assert.deepEqual(result.state.projects[0].stages[0].snapshots,stage.snapshots);assert.deepEqual(result.state.projects[0].issues,old.projects[0].issues);assert.deepEqual(old,before);});
test('旧规则阶段迁移只执行一次',()=>{const old=seed();delete old.stageAcceptancePolicy;old.projects[0].stages[0].status='passed';old.projects[0].stages[0].snapshots.push({issues:[{id:'i1',status:'review'}]});const result=migrateStageAcceptancePolicy(old);const again=migrateStageAcceptancePolicy(result.state);assert.equal(result.restoredStages,1);assert.equal(again.changed,false);assert.deepEqual(again.state,result.state);});
test('媒体新规则升级只加标记，不删除旧材料与历史',()=>{const old=seed();delete old.mediaPolicy;const before=structuredClone(old),result=migrateMediaPolicy(old);assert.equal(result.changed,true);assert.equal(result.state.mediaPolicy,2);assert.deepEqual(result.state.projects,before.projects);assert.deepEqual(old,before);assert.equal(migrateMediaPolicy(result.state).changed,false);});

test('旧材料缺少现场影像时主业主不能确认',()=>{const s=seed(),before=structuredClone(s);assert.throws(()=>act(s,owner,'acceptMaterial',{id:'m1'}),/3 张照片/);assert.deepEqual(s,before);});
test('管家补齐旧材料三张照片和一段视频后才能确认',()=>{let s=seed();assert.throws(()=>act(s,keeper,'supplementMaterialEvidence',{id:'m1',media:capturePhotos}),/1 段视频/);s=act(s,keeper,'supplementMaterialEvidence',{id:'m1',media:materialEvidence});assert.equal(materialEvidenceReady(s.projects[0].materials[0].media),true);s=act(s,owner,'acceptMaterial',{id:'m1'});assert.equal(s.projects[0].materials[0].status,'confirmed');});
test('材料问题重新提交必须使用最新三张现场照片和一段现场视频',()=>{let s=act(seed(),owner,'rejectMaterial',{id:'m2',note:'数量有差异'});assert.throws(()=>act(s,keeper,'resubmitMaterial',{id:'m2',note:'已核查',media:capturePhotos}),/1 段视频/);assert.throws(()=>act(s,keeper,'resubmitMaterial',{id:'m2',note:'已核查',media:[...capturePhotos,uploadVideo]}),/1 段视频/);s=act(s,keeper,'resubmitMaterial',{id:'m2',note:'已核查',media:materialEvidence});assert.equal(s.projects[0].materials[1].status,'pending');});
test('新材料批次必须现场拍三张照片并录一段视频',()=>{const data={name:'测试材料',brand:'A',spec:'规格',quantity:'12',unit:'米',date:TODAY,location:'厨房'};for(const a of [worker,owner,family,director])assert.throws(()=>act(seed(),a,'addMaterial',{...data,media:materialEvidence}),/身份/);assert.throws(()=>act(seed(),keeper,'addMaterial',{...data,media:capturePhotos}),/1 段视频/);assert.throws(()=>act(seed(),keeper,'addMaterial',{...data,media:[...capturePhotos,uploadVideo]}),/1 段视频/);const s=act(seed(),keeper,'addMaterial',{...data,media:materialEvidence});assert.equal(s.projects[0].materials.length,3);assert.equal(materialEvidenceReady(s.projects[0].materials.at(-1).media),true);});
test('材料数量必须大于零',()=>{const data={name:'测试材料',brand:'A',spec:'规格',quantity:'0',unit:'米',date:TODAY,location:'厨房',media:materialEvidence};assert.throws(()=>act(seed(),keeper,'addMaterial',data),/数量/);});

test('可进场反馈不会自动改排程，管家确认才更新日期',()=>{let s=act(seed(),{role:'worker',worker:'w2'},'availability',{date:'2026-09-20',note:'前一项目20日完成'});assert.equal(s.projects[0].schedules[1].start,'2026-09-18');const a=s.projects[0].availability[0];s=act(s,keeper,'saveSchedule',{id:'s2',trade:'泥瓦工',worker:'w2',start:'2026-09-21',end:'2026-09-30',excluded:'2026-09-22',remaining:'防水铺贴',availabilityId:a.id});assert.equal(s.projects[0].availability[0].status,'confirmed');assert.equal(s.projects[0].schedules[1].start,'2026-09-21');});
test('成员申请通过前无项目访问权，不能再批准第二位主业主',()=>{let s=seed();assert.equal(visibleProjects(s,{role:'worker',worker:'a1'}).length,0);s=act(s,keeper,'approveMember',{id:'a1'});const m=s.projects[0].members.find(m=>m.name==='刘师傅');assert.equal(visibleProjects(s,{role:'worker',worker:m.id}).length,1);s=act(s,keeper,'applyMember',{name:'另一位业主',role:'owner'});assert.throws(()=>act(s,keeper,'approveMember',{id:s.projects[0].applications.at(-1).id}),/一位主业主/);});
test('施工图可单独上传 PDF、单独上传 DWG 或同时上传',()=>{const base={name:'全屋施工图',kind:'drawing',version:'V3',room:'厨房、主卫、玄关'},pdf={name:'v3.pdf',kind:'pdf'},dwg={name:'v3.dwg',kind:'dwg'};let s=seed();s=act(s,designer,'addDesign',{...base,files:[pdf]});assert.deepEqual(s.projects[0].designs[0].files,[pdf]);assert.equal(s.projects[0].designs[0].room,'厨房、主卫、玄关');s=act(s,director,'addDesign',{...base,version:'V4',files:[dwg]});assert.deepEqual(s.projects[0].designs[0].files,[dwg]);s=act(s,designer,'addDesign',{...base,version:'V5',files:[pdf,dwg]});assert.equal(s.projects[0].designs[0].files.length,2);assert.equal(s.projects[0].designs.filter(d=>d.kind==='drawing'&&d.current).length,1);assert.equal(s.projects[0].designs.filter(d=>d.kind==='drawing').length,5);});
test('施工图至少需要一个 PDF 或 DWG，且仍遵守角色权限',()=>{const data={name:'全屋施工图',kind:'drawing',version:'V3',room:'全屋',files:[]};assert.throws(()=>act(seed(),designer,'addDesign',data),/至少选择一个 PDF 或 DWG/);assert.throws(()=>act(seed(),designer,'addDesign',{...data,files:[{name:'图片.jpg',kind:'image'}]}),/至少选择一个 PDF 或 DWG/);assert.throws(()=>act(seed(),keeper,'addDesign',{...data,files:[{name:'v3.pdf',kind:'pdf'}]}),/身份/);assert.throws(()=>act(seed(),designer,'addDesign',{name:'全景',version:'V1',room:'全屋',kind:'panorama',url:'javascript:alert(1)'}),/https/);});
test('设计师无施工安排、材料登记和整改安排权限',()=>{const s=seed();assert.throws(()=>act(s,designer,'saveSchedule',{id:'s1'}),/身份/);assert.throws(()=>act(s,designer,'addMaterial',{}),/身份/);assert.throws(()=>act(s,designer,'assignIssue',{id:'i2'}),/身份/);});
test('旧演示数据一次性加入设计师且保留原记录',()=>{const old=seed();delete old.teamRolePolicy;old.projects[0].members=old.projects[0].members.filter(m=>m.role!=='designer');const before=structuredClone(old),result=migrateTeamRolePolicy(old);assert.equal(result.changed,true);assert.equal(result.addedDesigners,1);assert.equal(result.state.teamRolePolicy,1);assert.ok(result.state.projects[0].members.some(m=>m.id==='designer'&&m.role==='designer'));assert.deepEqual(result.state.projects[0].feed,before.projects[0].feed);assert.deepEqual(old,before);const again=migrateTeamRolePolicy(result.state);assert.equal(again.changed,false);assert.deepEqual(again.state,result.state);});

test('首版固定为已确认的 11 个施工阶段和顺序',()=>{const stages=seed().projects[0].stages;assert.equal(stages.length,11);assert.deepEqual(stages.map(s=>s.name),['拆改阶段','砌墙阶段','水电隐蔽工程','防水与闭水试验','泥瓦铺贴','木工施工','油漆施工','美缝阶段','安装与收口','保洁阶段','竣工验收与交付']);assert.deepEqual(stages.map(s=>s.order),Array.from({length:11},(_,i)=>i+1));assert.equal(STAGE_TEMPLATES.length,11);const demolition=stages[0];assert.equal(demolition.checklist.length,5);assert.deepEqual(demolition.checklist.map(c=>c.text),['实际拆除范围与施工图或现场交底一致，没有漏拆、错拆。','承重墙、梁、柱、外墙及公共区域设施没有被违规破坏。','给排水、电线、燃气及排烟管道没有损坏。','门洞、墙体开口及拆除后的尺寸符合后续砌墙和安装要求。','建筑垃圾已清理。']);});

test('竣工清单删除空气检测项后显示九项，旧提交和验收历史保留',()=>{const current=stageById(seed(),'st-final');assert.equal(current.checklist.length,9);assert.deepEqual(current.checklist.map(item=>item.id),['st-final-c1','st-final-c2','st-final-c3','st-final-c4','st-final-c5','st-final-c6','st-final-c7','st-final-c8','st-final-c10']);assert.ok(current.checklist.every(item=>!item.text.includes('空气质量检测')));const old=seed();delete old.finalChecklistPolicy;const final=stageById(old,'st-final');final.checklist.splice(8,0,{id:'st-final-c9',text:'旧空气质量检测要求'});final.submission={by:'旧提交人',checks:final.checklist.map(item=>item.id)};final.snapshots.push({by:'旧确认人',checks:final.submission.checks});final.history.push({by:'测试',text:'旧竣工历史',time:'旧时间'});const before=structuredClone(old),result=migrateFinalChecklistPolicy(old),updated=stageById(result.state,'st-final');assert.equal(result.changed,true);assert.equal(updated.checklist.length,9);assert.equal(updated.checklist.at(-1).id,'st-final-c10');assert.deepEqual(updated.submission,before.projects[0].stages.find(item=>item.id==='st-final').submission);assert.deepEqual(updated.snapshots,final.snapshots);assert.deepEqual(updated.history,final.history);assert.deepEqual(old,before);assert.equal(migrateFinalChecklistPolicy(result.state).changed,false);});

test('旧三阶段数据升级为 11 阶段并保留原编号、影像和历史',()=>{const old=seed();delete old.stageCatalogPolicy;old.projects[0].stages=old.projects[0].stages.filter(s=>['st1','st2','st3'].includes(s.id));old.projects[1].stages=[];stageById(old,'st1').media=[capturePhoto()];stageById(old,'st1').history.push({by:'测试',text:'旧历史',time:'旧时间'});const before=structuredClone(old),result=migrateStageCatalog(old);assert.equal(result.changed,true);assert.equal(result.state.projects[0].stages.filter(s=>s.order<=11).length,11);assert.equal(stageById(result.state,'st1').name,'水电隐蔽工程');assert.deepEqual(stageById(result.state,'st1').media,before.projects[0].stages.find(s=>s.id==='st1').media);assert.ok(stageById(result.state,'st1').history.some(h=>h.text==='旧历史'));assert.deepEqual(result.state.projects[0].issues,before.projects[0].issues);assert.deepEqual(old,before);const again=migrateStageCatalog(result.state);assert.equal(again.changed,false);assert.deepEqual(again.state,result.state);});
test('旧拆改六项清单升级为五项并保留已有提交和历史',()=>{const old=seed();old.stageCatalogPolicy=1;const demolition=stageById(old,'st-demolition');demolition.checklist=[{id:'st-demolition-c1',text:'旧1'},{id:'st-demolition-c2',text:'旧2'},{id:'st-demolition-c3',text:'旧3'},{id:'st-demolition-c4',text:'旧4'},{id:'st-demolition-c5',text:'旧5'},{id:'st-demolition-c6',text:'旧6'}];demolition.submission={checks:demolition.checklist.map(c=>c.id),by:'旧提交人'};demolition.history.push({by:'测试',text:'旧拆改历史',time:'旧时间'});const before=structuredClone(old),result=migrateStageCatalog(old),updated=stageById(result.state,'st-demolition');assert.equal(result.changed,true);assert.equal(result.state.stageCatalogPolicy,2);assert.deepEqual(updated.checklist.map(c=>c.id),['st-demolition-c1','st-demolition-c2','st-demolition-c4','st-demolition-c5','st-demolition-c6']);assert.deepEqual(updated.submission,before.projects[0].stages[0].submission);assert.deepEqual(updated.history,before.projects[0].stages[0].history);assert.deepEqual(old,before);});

test('防水四节点按顺序取证，第二遍防水完成后直接送审', () => {
  const id = 'st-waterproof';
  let state = act(seed(), {role:'worker',worker:'w6'}, 'requestStageAcceptance', stageRequestData(id));
  const capture = (nodeId, occurredAt, options = {}) => act(state, keeper, 'submitWaterproofNode', {
    id, nodeId, occurredAt, note:'防水范围及关键部位已核对', media:capturePhotos, ...options
  });
  assert.throws(() => act(state, keeper, 'submitStage', stageData(state,id,[])), /4 个防水节点/);
  assert.throws(() => capture('first-start','2026-09-10T09:00',{media:[...capturePhotos.slice(0,2),captureVideo]}), /3 张照片/);
  state = capture('first-start','2026-09-10T09:00');
  assert.throws(() => capture('first-end','2026-09-13T08:59',{outcome:'passed'}), /72 小时/);
  state = capture('first-end','2026-09-13T10:00',{outcome:'passed'});
  state = capture('backfill','2026-09-13T12:00');
  for (const old of ['second-start','second-end']) assert.throws(() => capture(old,'2026-09-14T09:00'), /未找到防水节点/);
  state = capture('second-coat','2026-09-14T09:00');
  const data = stageData(state,id,[]);
  assert.equal(data.checks.length,9);
  assert.throws(() => act(state,keeper,'submitStage',{...data,checks:data.checks.slice(0,-1)}), /还差 1 项/);
  state = act(state,keeper,'submitStage',data);
  const stage = stageById(state,id);
  assert.equal(stage.status,'review');
  assert.equal(stage.waterproofNodes.length,4);
  assert.equal(stage.submission.photos,3);
  assert.equal(stage.submission.waterproof.firstHours,73);
  assert.equal(stage.submission.waterproof.secondCoatAt,'2026-09-14T09:00');
  assert.equal('secondHours' in stage.submission.waterproof,false);
});

test('网页旧五节点留档，旧待审据实通过或退回，未送审可改走第四节点', () => {
  const id = 'st-waterproof';
  const source = readyForFinal();
  const stage = stageById(source,id);
  const oldChecks = [...stage.checklist.slice(0,8),
    {id:'old-check-second-test',text:'原第二次闭水检查'}, stage.checklist.at(-1)];
  const oldSecond = [
    {...stage.waterproofNodes[3], id:'second-start',name:'第二遍防水完成＋第二次闭水开始',note:'旧起始水位 5 厘米'},
    {...stage.waterproofNodes[3], id:'second-end',name:'第二次闭水结束',occurredAt:'2026-09-16T09:00',outcome:'passed',note:'旧结束水位 5 厘米'}
  ];
  stage.waterproofNodes.splice(3,1,...oldSecond);
  stage.checklist = oldChecks;
  stage.submission.checks = oldChecks.map(item=>item.id);
  stage.submission.waterproof = {...stage.submission.waterproof,secondHours:48,secondEnd:oldSecond[1].occurredAt,
    nodeIds:stage.waterproofNodes.map(row=>row.id)};
  delete stage.submission.actorId;
  stage.snapshots = [];
  stage.status = 'review';
  source.waterproofNodePolicy = 1;
  const migrated = migrateWaterproofNodePolicy(source).state;
  assert.deepEqual(stageById(migrated,id).waterproofNodes,stage.waterproofNodes);
  assert.deepEqual(stageById(migrated,id).waterproofLegacyChecklist,oldChecks);
  assert.deepEqual(stageById(migrated,id).submission,stage.submission);
  const passed = act(migrated,owner,'acceptStage',{id});
  assert.equal(stageById(passed,id).status,'passed');
  assert.deepEqual(finalStageBlockers(passed.projects[0]),[]);
  const rejected = act(migrated,owner,'rejectStage',{id,note:'核对管根'});
  assert.equal(stageById(rejected,id).status,'rejected');
  assert.deepEqual(stageById(rejected,id).waterproofNodes,stage.waterproofNodes);
  const failed = structuredClone(migrated);
  stageById(failed,id).waterproofNodes[4].outcome = 'failed';
  assert.throws(() => act(failed,owner,'acceptStage',{id}), /防水送审依据/);
  stageById(failed,id).status = 'applied';
  const renewed = act(failed,keeper,'submitWaterproofNode',{id,nodeId:'second-coat',occurredAt:'2026-09-17T09:00',
    note:'新拍第二遍防水',media:capturePhotos});
  assert.equal(stageById(renewed,id).waterproofNodes.length,4);
  assert.deepEqual(stageById(renewed,id).waterproofArchive[0].nodes,stageById(failed,id).waterproofNodes.slice(3));
});

test('防水节点更正须重新现场拍三张照片并保留旧版本',()=>{const waterproofWorker={role:'worker',worker:'w6'};let s=act(seed(),waterproofWorker,'requestStageAcceptance',stageRequestData('st-waterproof'));s=act(s,keeper,'submitWaterproofNode',{id:'st-waterproof',nodeId:'first-start',occurredAt:'2026-09-10T09:00',note:'第一次记录',media:capturePhotos});assert.throws(()=>act(s,keeper,'correctWaterproofNode',{id:'st-waterproof',nodeId:'first-start',occurredAt:'2026-09-10T08:30',note:'更正后的记录',reason:'时间填写错误',media:capturePhotos.slice(0,2)}),/3 张照片/);s=act(s,keeper,'correctWaterproofNode',{id:'st-waterproof',nodeId:'first-start',occurredAt:'2026-09-10T08:30',note:'更正后的记录',reason:'时间填写错误',media:capturePhotos});const record=stageById(s,'st-waterproof').waterproofNodes[0];assert.equal(record.occurredAt,'2026-09-10T08:30');assert.equal(record.revisions.length,1);assert.equal(record.revisions[0].occurredAt,'2026-09-10T09:00');assert.equal(record.revisions[0].reason,'时间填写错误');});

test('旧浏览器数据升级防水节点时保留师傅申请和现场照片',()=>{const old=seed();delete old.waterproofNodePolicy;const stage=stageById(old,'st-waterproof');delete stage.waterproofNodes;stage.status='applied';stage.applications=[{by:'吴师傅',photos:3,media:structuredClone(capturePhotos)}];const before=structuredClone(old),result=migrateWaterproofNodePolicy(old),updated=stageById(result.state,'st-waterproof');assert.equal(result.changed,true);assert.equal(result.state.waterproofNodePolicy,2);assert.deepEqual(updated.waterproofNodes,[]);assert.equal(updated.status,'applied');assert.deepEqual(updated.applications,before.projects[0].stages.find(item=>item.id==='st-waterproof').applications);assert.deepEqual(old,before);assert.equal(migrateWaterproofNodePolicy(result.state).changed,false);assert.equal(WATERPROOF_NODE_TEMPLATES.length,4);});

test('阶段照片规则只统计现场拍摄照片，补充视频不计入三张',()=>{assert.equal(stageEvidenceReady(capturePhotos),true);assert.equal(stageEvidenceReady([capturePhoto(),capturePhoto(2),captureVideo]),false);assert.equal(stageEvidenceReady([capturePhoto(),capturePhoto(2),uploadPhoto,captureVideo]),false);});

test('竣工验收受前十阶段、问题和材料三类门槛限制',()=>{const s=seed(),blockers=finalStageBlockers(s.projects[0]);assert.equal(blockers.length,3);assert.match(blockers.join('；'),/阶段未通过/);assert.match(blockers.join('；'),/项目问题/);assert.match(blockers.join('；'),/材料批次/);const data=stageData(s,'st-final');assert.throws(()=>act(s,keeper,'submitStage',data),/暂不能提交竣工验收/);});

test('竣工试用副本只模拟门槛，原项目记录不变且可体验归档与售后',()=>{const original=seed(),before=structuredClone(original);let trial=createFinalTrialState(original),p=trial.projects[0];assert.deepEqual(original,before);assert.equal(p.finalTrial.kind,'final-flow');assert.equal(p.finalTrial.actualBlockers.length,3);assert.deepEqual(finalStageBlockers(p),[]);assert.notEqual(stageById(trial,'st-demolition').status,'passed');trial=act(trial,keeper,'submitStage',stageData(trial,'st-final'));trial=act(trial,owner,'acceptStage',{id:'st-final'});assert.equal(trial.projects[0].status,'已完工');trial=act(trial,owner,'reportWarranty',{title:'试用售后问题',location:'厨房',description:'模拟柜门松动'});const id=trial.projects[0].afterSales[0].id;trial=act(trial,keeper,'followupWarranty',{id,note:'模拟安排维修'});trial=act(trial,owner,'closeWarranty',{id,note:'模拟处理完成'});assert.equal(trial.projects[0].afterSales[0].status,'closed');assert.equal(stageById(trial,'st-final').status,'passed');assert.deepEqual(original,before);assert.equal(finalStageBlockers(original.projects[0]).length,3);});

test('竣工阶段只能由管家提交，主业主通过后项目完工归档',()=>{let s=readyForFinal(),data=stageData(s,'st-final');assert.deepEqual(finalStageBlockers(s.projects[0]),[]);assert.throws(()=>act(s,worker,'submitStage',data),/身份/);s=act(s,keeper,'submitStage',data);assert.equal(stageById(s,'st-final').status,'review');s=act(s,owner,'acceptStage',{id:'st-final'});assert.equal(stageById(s,'st-final').status,'passed');assert.equal(s.projects[0].status,'已完工');assert.ok(s.projects[0].completedAt);assert.equal(stageById(s,'st-final').snapshots.length,1);});

test('项目完工后施工历史只读，另建售后记录不改变竣工结论',()=>{let s=readyForFinal();s=act(s,keeper,'submitStage',stageData(s,'st-final'));s=act(s,owner,'acceptStage',{id:'st-final'});const archived=structuredClone(s.projects[0].stages);assert.throws(()=>act(s,owner,'reportIssue',{title:'旧流程问题',location:'客厅',description:'不应写入'}),/已归档/);assert.throws(()=>act(s,keeper,'addMaterial',{name:'材料',brand:'A',spec:'B',quantity:'1',unit:'件',date:TODAY,location:'客厅',media:materialEvidence}),/已归档/);s=act(s,owner,'reportWarranty',{title:'柜门松动',location:'厨房',description:'完工后发现柜门松动',media:[uploadPhoto]});assert.equal(s.projects[0].afterSales.length,1);assert.equal(s.projects[0].status,'已完工');assert.equal(stageById(s,'st-final').status,'passed');assert.deepEqual(s.projects[0].stages,archived);const id=s.projects[0].afterSales[0].id;s=act(s,keeper,'followupWarranty',{id,note:'已联系安装师傅上门处理'});s=act(s,owner,'closeWarranty',{id,note:'已处理完成'});assert.equal(s.projects[0].afterSales[0].status,'closed');assert.equal(s.projects[0].status,'已完工');});

test('旧浏览器数据升级增项模块时保留全部原记录',()=>{const old=seed();delete old.extraPolicy;delete old.projects[0].extras;old.projects[0].issues.push({id:'keep-me'});const migrated=migrateExtraPolicy(old);assert.equal(migrated.changed,true);assert.deepEqual(migrated.state.projects[0].extras,[]);assert.ok(migrated.state.projects[0].issues.some(i=>i.id==='keep-me'));assert.equal(migrateExtraPolicy(migrated.state).changed,false);});

test('管家登记增项须有依据并自动汇总材料费和人工费',()=>{const s=seed();assert.throws(()=>addExtra(s,extraData({media:[]})),/至少提供/);assert.throws(()=>applyAction(s,owner,'p1','addExtra',extraData()),/身份/);const result=addExtra(s),x=result.state.projects[0].extras[0];assert.equal(x.id,result.id);assert.equal(x.status,'extra_pending');assert.equal(x.totalCost,500);assert.equal(x.version,1);assert.equal(x.versions.length,1);assert.doesNotMatch(x.history.map(h=>h.text).join(' '),/500/);const fileOnly=addExtra(s,extraData({media:[],files:[{name:'报价说明.docx',kind:'file'}]}));assert.equal(fileOnly.state.projects[0].extras[0].evidence[0].kind,'file');});

test('业主拒绝后管家建立新版本，旧版本保留；业主确认并安排后只对责任师傅显示',()=>{let result=addExtra(seed()),s=result.state,id=result.id;assert.equal(extraVisibleToActor(s.projects[0].extras[0],worker),false);s=act(s,owner,'rejectExtraProposal',{id,note:'价格需要调整'});s=act(s,keeper,'reviseExtra',{...extraData({materialCost:'150',laborCost:'250',delayDays:'0',media:[capturePhoto(21)]}),id});let x=s.projects[0].extras[0];assert.equal(x.version,2);assert.equal(x.totalCost,400);assert.equal(x.versions.length,2);assert.equal(x.versions[0].totalCost,500);assert.equal(x.status,'extra_pending');assert.equal(extraVisibleToActor(x,worker),false);s=act(s,owner,'acceptExtraProposal',{id});x=s.projects[0].extras[0];assert.equal(x.status,'extra_confirmed');assert.equal(x.confirmedVersion,2);assert.equal(extraVisibleToActor(x,worker),false);s=act(s,keeper,'scheduleExtra',{id,worker:'w1',start:'2026-09-20',end:'2026-09-21'});x=s.projects[0].extras[0];assert.equal(extraVisibleToActor(x,worker),true);assert.equal(extraVisibleToActor(x,{role:'worker',worker:'w2'}),false);});

test('增项须经业主确认后安排，责任师傅和管家各拍三张照片完成验收',()=>{let result=addExtra(seed()),s=result.state,id=result.id;assert.throws(()=>act(s,keeper,'scheduleExtra',{id,worker:'w1',start:'2026-09-20',end:'2026-09-21'}),/状态/);s=act(s,owner,'acceptExtraProposal',{id});s=act(s,keeper,'scheduleExtra',{id,worker:'w1',start:'2026-09-20',end:'2026-09-21'});assert.throws(()=>act(s,worker,'requestExtraAcceptance',{id,note:'完成',media:capturePhotos.slice(0,2)}),/至少 3 张/);assert.throws(()=>act(s,{role:'worker',worker:'w2'},'requestExtraAcceptance',{id,note:'完成',media:capturePhotos}),/责任师傅/);s=act(s,worker,'requestExtraAcceptance',{id,note:'完成',media:capturePhotos});assert.equal(s.projects[0].extras[0].status,'extra_applied');assert.throws(()=>act(s,keeper,'submitExtraAcceptance',{id,note:'检查通过',media:capturePhotos.slice(0,2)}),/至少 3 张/);s=act(s,keeper,'submitExtraAcceptance',{id,note:'检查通过',media:capturePhotos});s=act(s,owner,'acceptExtraCompletion',{id});const x=s.projects[0].extras[0];assert.equal(x.status,'extra_completed');assert.equal(x.applications[0].photos,3);assert.equal(x.submission.photos,3);});

test('增项未确认可由管家撤回，已确认未开工须由主业主确认取消',()=>{let first=addExtra(seed()),s=act(first.state,keeper,'cancelExtraBeforeConfirmation',{id:first.id,note:'需求取消'});assert.equal(s.projects[0].extras[0].status,'extra_cancelled');let second=addExtra(seed());s=act(second.state,owner,'acceptExtraProposal',{id:second.id});s=act(s,keeper,'requestExtraCancel',{id:second.id,note:'现场不再需要'});assert.equal(s.projects[0].extras[0].status,'extra_cancel_pending');s=act(s,owner,'acceptExtraCancel',{id:second.id});assert.equal(s.projects[0].extras[0].status,'extra_cancelled');});

test('已开工增项只能记录工程量并由主业主确认终止结算',()=>{let result=addExtra(seed()),s=result.state,id=result.id;s=act(s,owner,'acceptExtraProposal',{id});s=act(s,keeper,'scheduleExtra',{id,worker:'w1',start:'2026-09-20',end:'2026-09-21'});assert.throws(()=>act(s,keeper,'cancelExtraBeforeConfirmation',{id,note:'直接取消'}),/状态/);s=act(s,keeper,'requestExtraSettlement',{id,completedQuantity:'已完成插座开槽 2 处',actualCost:'180',note:'双方核对现场后结算',media:[capturePhoto(30)]});assert.equal(s.projects[0].extras[0].status,'extra_settlement');s=act(s,owner,'acceptExtraSettlement',{id});const x=s.projects[0].extras[0];assert.equal(x.status,'extra_terminated');assert.equal(x.settlement.actualCost,180);assert.ok(x.history.length>=5);assert.doesNotMatch(x.history.map(h=>h.text).join(' '),/180/);});

test('家庭成员和设计师的增项金额权限分别由业主和负责人控制',()=>{let s=seed();s=act(s,owner,'setExtraPriceAccess',{memberId:'family',allowed:true});assert.equal(s.projects[0].members.find(m=>m.id==='family').extraPriceAuthorized,true);assert.throws(()=>act(s,keeper,'setExtraPriceAccess',{memberId:'family',allowed:false}),/身份/);s=act(s,director,'setExtraPriceAccess',{memberId:'designer',allowed:true});assert.equal(s.projects[0].members.find(m=>m.id==='designer').extraPriceAuthorized,true);assert.throws(()=>act(s,owner,'setExtraPriceAccess',{memberId:'designer',allowed:false}),/身份/);});

test('待业主确认的增项进入首页待确认数量',()=>{const result=addExtra(seed()),p=result.state.projects[0];assert.equal(pendingCounts(p).extras,1);const s=act(result.state,owner,'acceptExtraProposal',{id:result.id});assert.equal(pendingCounts(s.projects[0]).extras,0);});
