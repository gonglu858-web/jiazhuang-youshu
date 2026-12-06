const business = require('./business');
const waterproof = require('./waterproof');
const { STAGES } = require('./seed');

const checks = [
  '实际拆除范围与施工图或现场交底一致，没有漏拆、错拆。',
  '承重墙、梁、柱、外墙及公共区域设施没有被违规破坏。',
  '给排水、电线、燃气及排烟管道没有损坏。',
  '门洞、墙体开口及拆除后的尺寸符合后续砌墙和安装要求。',
  '建筑垃圾已清理。'
];
const masonryChecks = [
  '新墙的位置、长度、厚度、高度及门洞尺寸与施工图或现场交底一致。',
  '砖块、砌块、砂浆等材料与项目约定一致，没有使用错误材料。',
  '墙体砌筑平整、垂直，砖缝错开，灰缝饱满，没有明显松动或贯通缝。',
  '新墙与原墙、柱体交接位置已做拉结和防开裂处理。',
  '门洞、窗洞上方已按要求设置过梁，预留洞口和安装位置正确。',
  '卫生间、厨房等潮湿区域的墙体底部已按设计做好防潮或挡水处理。',
  '墙体顶部封堵牢固，管线孔洞和后续施工位置已经预留，现场清理完成。'
];
const utilitiesChecks = [
  '开关、插座、灯位、给水点和排水点的位置及数量与施工图或现场交底一致。',
  '电线、线管、水管和排水管的品牌及规格与项目约定一致。',
  '电线已经完整穿管，线管和底盒固定牢固，没有裸线或违规暗接接头。',
  '强电和弱电分开布置，交叉位置做好保护，各回路标识清楚。',
  '配电回路、接地和漏电保护符合设计要求，并在通电前完成检查。',
  '给水管固定牢固，冷热水区分清楚，没有渗漏，并已完成打压试验和记录。',
  '排水通畅、坡向正确；暗装或埋地排水管在封闭前已经完成灌水或通水检查。',
  '开槽没有破坏承重结构，管线交叉、转弯和出墙位置已经做好保护。',
  '封闭前已记录完整管线走向、关键节点、打压结果和各房间完成情况，便于后续施工与维修。'
];
const carpentryChecks = [
  '吊顶、背景墙、窗帘盒和门套基层等位置及尺寸与施工图或现场交底一致。',
  '龙骨、石膏板、木板及辅料的品牌、规格和数量与项目约定一致。',
  '封板前完成吊顶内部管线、设备、检修口和预留位置检查，并拍摄隐蔽记录。',
  '吊杆、龙骨及连接件安装牢固，间距和固定方式符合设计及材料要求。',
  '重型灯具和设备设置独立可靠的固定位置，不能直接由普通吊顶龙骨承重。',
  '石膏板或其他面板安装平整牢固，没有明显破损、松动和变形；接缝及转角位置按工艺处理。',
  '空调风口、灯位、窗帘、电器、开关插座及后续安装位置预留正确，没有被木作遮挡。',
];
const tilingChecks = [
  '瓷砖、石材和粘结材料与项目约定一致。',
  '铺贴前已经确认排版、起铺位置、拼花方向和非整砖位置。',
  '墙砖、地砖粘贴牢固；发现空鼓时记录具体位置和范围，整改后重新检查。',
  '墙地砖表面平整，墙面垂直，阴阳角方正，砖缝顺直、宽度均匀。',
  '砖面没有明显裂纹、缺角、破损、污染和影响整体效果的色差。',
  '门洞、墙角、窗台、地漏、管道和开关插座周围的切割及收口整齐。',
  '卫生间、阳台等用水区域坡向地漏，没有倒坡和明显积水，排水通畅。',
  '砖缝内没有影响后续施工的水泥或粘结材料，留缝深度满足后续美缝施工。',
  '门、橱柜、洁具等后续安装所需的高度和尺寸已经预留，完成面做好保护。'
];
const paintingChecks = [
  '腻子、底漆和面漆的品牌、型号、颜色及批次与项目约定一致。',
  '施工前基层牢固、干燥，没有明显空鼓和开裂；石膏板接缝、钉眼及阴阳角已经处理。',
  '腻子层平整、牢固，没有粉化、起皮和明显裂缝。',
  '墙面、顶面打磨平整，阴阳角顺直，没有明显砂纸痕和凹凸。',
  '底漆和面漆按照约定的施工遍数完成，每道工序干燥后再进行下一道。',
  '完成面的颜色和光泽基本一致，没有透底、漏刷、流坠、刷纹、起泡和脱皮。',
  '墙面和顶面干燥后没有明显裂缝、污渍、色差及修补痕迹。',
  '门窗、瓷砖、开关插座、灯位及其他成品没有被涂料污染，边缘收口整齐。',
  '按房间拍摄基层、腻子、底漆和面漆完成情况，并记录发现的问题及整改结果。'
];
const groutingChecks = [
  '美缝剂的品牌、类型、颜色和批次与项目约定一致，正式施工前完成颜色样板确认。',
  '施工前瓷砖及砖缝已经达到材料要求的干燥条件。',
  '砖缝内的水泥、灰尘、油污和积水已经清理，清缝深度满足所用材料要求。',
  '美缝填充连续、饱满，没有明显漏打、断点、气泡、凹陷和开裂。',
  '美缝表面平滑，宽度基本一致，十字交接、阴阳角和收尾位置处理完整。',
  '同一区域颜色和光泽基本一致，砖面没有明显残胶、污染、划伤和崩边。',
  '墙地转角、门槛、管根及需要伸缩的位置，按照设计和材料要求使用适合的填缝或密封材料。',
  '达到规定固化时间后，美缝没有明显脱落、松动和软化；固化前避免踩踏、沾水和污染。',
  '按房间拍摄颜色样板、清缝情况、完成效果和问题整改结果。'
];
const installationChecks = [
  '门、柜体、洁具、灯具、开关插座、五金及其他安装产品的品牌、型号、颜色和数量与项目约定一致。',
  '室内门、门套和五金安装牢固，门扇开启、关闭和锁具使用顺畅，没有明显碰擦及异常缝隙。',
  '橱柜、衣柜和其他定制柜体安装牢固，位置及尺寸正确，柜门和抽屉开关顺畅。',
  '马桶、台盆、花洒、龙头、地漏及卫浴五金安装牢固，通水和排水正常，没有渗漏。',
  '开关、插座、灯具及面板安装端正、牢固，控制关系正确，通电检查没有异常。',
  '木地板、踢脚线、门槛石和压条安装平整、牢固，接缝及转角收口完整。',
  '空调风口、电器、窗帘和其他设备的安装位置与预留接口匹配，没有遮挡检修口。',
  '柜体、墙面、台面、洁具及门窗周边的打胶连续、整齐，没有明显漏打、开裂和污染。',
  '墙面、地面、顶面及不同材料交接位置收口完整，没有明显孔洞、裸露基层和松动部件。',
  '按房间和安装类别拍摄完成效果、功能测试以及问题整改结果。'
];
const cleaningChecks = [
  '施工工具、包装、剩余材料及装修垃圾已经清理，公共通道和电梯等区域没有遗留垃圾。',
  '墙面、顶面、地面、瓷砖、木地板和踢脚线表面没有明显积灰和污渍。',
  '涂料、胶渍、水泥和保护膜等施工残留已经清除，没有因清洁造成划伤、腐蚀或掉色。',
  '门窗、玻璃、窗槽、柜体、抽屉及台面内外清洁，没有明显灰尘和杂物。',
  '马桶、台盆、龙头、镜面、花洒和地漏清洁，排水口没有被清洁垃圾堵塞。',
  '灯具、开关插座面板、电器表面和空调风口清洁，没有积灰、水渍及清洁剂残留。',
  '清洁完成后，各房间能够正常进入和检查，检修口、开关、插座、地漏及设备没有被遮挡。',
  '保洁时发现的划伤、裂缝、松动、渗漏和其他施工问题，需要拍照并转为现场问题，不能用清洁处理代替整改。',
  '按房间拍摄保洁后的全景和重点位置，记录遗留物品、未完成区域及问题整改结果。'
];
const completion = require('./completion');
const definitions = new Map([
  [completion.name, { checks: completion.checks, photoGuide: '按房间记录竣工全景和重点设施' }],
  ['保洁', {
    trade: '保洁',
    checks: cleaningChecks,
    photoGuide: '按房间拍摄保洁后的全景和重点位置，记录遗留物品、未完成区域及问题整改结果'
  }],
  ['安装与收口', {
    trade: '安装',
    checks: installationChecks,
    photoGuide: '按房间和安装类别拍摄完成效果、功能测试以及问题整改结果。此阶段检查最终安装效果和功能，隐蔽管线沿用水电阶段记录。燃气设备及燃气管道由具备相应条件的人员按照项目所在地要求安装和检查'
  }],
  ['美缝', { trade: '美缝', checks: groutingChecks, photoGuide: '按房间记录颜色样板、清缝情况、完成效果和问题整改结果。施工温度、清缝深度和固化时间按所用产品说明及团队施工标准执行' }],
  ['油漆施工', { trade: '油漆', checks: paintingChecks, photoGuide: '按房间保留基层、腻子、底漆和面漆各工序完成情况及问题整改资料；最终现场照片不能替代各工序资料。施工遍数和平整度按项目约定、材料工艺及团队标准核对' }],
  ['泥瓦铺贴', { trade: '泥瓦', checks: tilingChecks, photoGuide: '覆盖各房间铺贴全景、排版和拼花、阴阳角与砖缝、管道和地漏收口、空鼓检查及用水区域排水测试' }],
  ['木工施工', { trade: '木工', checks: carpentryChecks, photoGuide: '覆盖吊顶龙骨全景、吊杆和连接节点、封板前管线、检修口、预留位置及封板后的完成效果' }],
  [waterproof.name, { trade: '防水', checks: waterproof.checks, photoGuide: '覆盖防水范围、关键节点和现场水位' }],
  ['拆改', { trade: '拆改', checks, photoGuide: '覆盖拆改前后全景、各房间完成情况和关键管线保护' }],
  ['砌墙', { trade: '泥瓦', checks: masonryChecks, photoGuide: '覆盖墙体全景、门洞尺寸、新旧墙连接、顶部封堵和潮湿区域底部处理' }],
  ['水电隐蔽工程', { trade: '水电', checks: utilitiesChecks, photoGuide: '覆盖各房间点位与管线全景、强弱电分布、管线交叉和出墙位置、给水打压结果、排水测试及关键节点' }]
]);
const statuses = { working: '待拆改师傅申请', applied: '待管家现场检查', review: '待主业主验收',
  returned: '待管家安排返工', passed: '主业主已通过' };
const labels = { apply: '师傅申请验收', submit: '管家提交验收', sendBack: '管家退回施工',
  reject: '主业主未通过', arrange: '管家安排返工', accept: '主业主验收通过' };
function requireFact(ok, message) {
  if (!ok) throw new Error(message);
}
function noteText(value) {
  requireFact(typeof value === 'string' && value.trim() && value.trim().length <= 1000, '请填写说明或原因（最多 1000 字）。');
  return value.trim();
}
function hasLocalStageApproval(row) {
  if (!Array.isArray(row?.history)) return false;
  const { version, status, history } = row;
  const [submission, approval] = history.slice(-2);
  if (!completion.hasStageApproval(version, status, submission, approval)) return false;
  if (history.filter(entry => entry?.version === version || entry?.version === version - 1).length !== 2) return false;
  if (row.stage !== waterproof.name) return true;
  try {
    return completion.hasWaterproofEvidence(submission, waterproof.progress(history).active);
  } catch {
    return false;
  }
}
function view(state, projectId, stageName = '拆改') {
  const project = business.project(state, projectId);
  const stage = state.stageAcceptances.find(row => row.projectId === projectId && row.stage === stageName);
  requireFact(definitions.has(stageName) && stage && Array.isArray(stage.history) && Array.isArray(state.issues), '当前项目没有可读取的阶段验收资料。');
  const member = business.membership(state, projectId);
  const finalStage = stageName === completion.name;
  const writable = project.status !== 'completed';
  const worker = member?.roles.includes('师傅') && member.trades.includes(definitions.get(stageName).trade);
  const manager = business.canManage(state, projectId);
  const owner = member?.roles.includes('主业主') && project.primaryOwnerId === state.currentUserId;
  const issues = state.issues.filter(i => i.projectId === projectId && (finalStage || i.stage === stage.stage ||
    (i.status !== 'closed' && !STAGES.includes(i.stage) && i.stage !== '无关联阶段')));
  const openCount = issues.filter(i => i.status !== 'closed').length;
  const submittedBySelf = stage.status === 'review' && stage.history[stage.history.length - 1]?.userId === state.currentUserId;
  const water = stageName === waterproof.name ? waterproof.progress(stage.history) : null;
  const waterApprovalReady = water && completion.hasWaterproofEvidence(stage.history.at(-1), water.active);
  const prerequisites = finalStage ? {
    phases: STAGES.filter(name => name !== completion.name && !hasLocalStageApproval(
      state.stageAcceptances.find(row => row.projectId === projectId && row.stage === name))),
    materials: completion.materialState(project.completionMaterials, projectId)
  } : null;
  return { project, stage, issues, openCount, owner: !!owner, manager, submittedBySelf, water, waterApprovalReady,
    prerequisites,
    canApply: writable && !finalStage && !!worker && stage.status === 'working',
    canInspect: writable && manager && (finalStage ? ['working', 'returned'].includes(stage.status) : stage.status === 'applied'),
    canArrange: writable && !finalStage && manager && stage.status === 'returned',
    canDecide: writable && !!owner && stage.status === 'review' && !submittedBySelf };
}
function statusText(status, stageName) {
  if (stageName === completion.name) return ({ working: '待管家提请交付', returned: '待管家补充后重交', passed: '已完工' })[status] || statuses[status];
  if (status === 'working' && definitions.has(stageName)) return '待' + definitions.get(stageName).trade + '师傅申请';
  return statuses[status];
}
function entry(state, projectId, stageName = '拆改') {
  if (!business.canRead(state, projectId) ||
      !state.stageAcceptances?.some(row => row.projectId === projectId && row.stage === stageName)) return null;
  const v = view(state, projectId, stageName);
  if (stageName === completion.name) {
    const task = v.canInspect ? (v.stage.status === 'returned' ? '补充资料并重交竣工验收' : '提请竣工验收与交付')
      : v.canDecide ? '待我确认竣工交付' : '';
    return { task, label: task || (v.stage.status === 'passed' ? '已完工 · 查看竣工验收与交付' : '查看竣工验收与交付进度') };
  }
  let task = '';
  if (v.canApply) {
    const last = v.stage.history[v.stage.history.length - 1];
    if (last?.action === 'sendBack') task = `查看${stageName}退回原因，返工后再申请`;
    else if (last?.action === 'arrange') task = `查看${stageName}返工安排，完成后再申请`;
    else task = `申请${stageName}验收`;
  } else if (v.canInspect) task = `待我检查${stageName}阶段`;
  else if (v.canArrange) task = `待我安排${stageName}返工`;
  else if (v.canDecide) task = `待我验收${stageName}阶段`;
  const label = task || (v.stage.status === 'passed' ? `查看${stageName}验收结果` : `查看${stageName}验收进度`);
  return { task, label };
}
function validateMedia(items, stage, actor, history) {
  requireFact(Array.isArray(items) && items.filter(i => i.type === 'image').length >= 3, '本次须重新现场拍摄至少 3 张照片。');
  const used = new Set(history.flatMap(row => (row.media || []).map(item => item.id)));
  const usedPaths = new Set(history.flatMap(row => (row.media || []).map(item => item.path)));
  requireFact(items.filter(i => i.type === 'image').length <= 9, '每次最多提交 9 张照片。');
  for (const item of items) {
    requireFact(item.source === 'camera' && item.saved && item.id && item.path && item.capturedAt &&
      (item.stage ?? '拆改') === stage.stage && item.actor === actor && item.version === stage.version && item.projectId === stage.projectId &&
      (item.type === 'image' || (item.type === 'video' && item.duration > 0 && item.duration <= 60)),
    '请使用本账号在本次验收中现场拍摄并保存的影像。');
    requireFact(!used.has(item.id) && !usedPaths.has(item.path), '已使用的影像不能重复提交。');
    used.add(item.id);
    usedPaths.add(item.path);
  }
}
function apply(state, projectId, actor, version, action, form, at, stageName = '拆改', nowMs = Date.now()) {
  const v = view(state, projectId, stageName);
  const finalStage = stageName === completion.name;
  requireFact(state.currentUserId === actor && v.stage.version === version, '账号或验收进度已变化，请重新查看。');
  const transitions = {
    apply: [v.canApply, 'applied', '师傅'], submit: [v.canInspect, 'review', '管家'],
    waterNode: [v.water && v.canInspect, 'applied', '管家'], waterCorrect: [v.water && v.canInspect, 'applied', '管家'],
    sendBack: [!finalStage && v.canInspect, 'working', '管家'], reject: [v.canDecide, 'returned', '主业主'],
    arrange: [v.canArrange, 'working', '管家'], accept: [v.canDecide, 'passed', '主业主']
  };
  const step = transitions[action];
  requireFact(Array.isArray(step) && step[0], '当前账号或阶段状态不允许此操作。');
  if (action === 'submit' && v.water) requireFact(v.water.ready, '请先完成四个防水取证节点。');
  if (finalStage && ['submit', 'accept'].includes(action)) {
    requireFact(!v.prerequisites.phases.length, '缺少主业主通过记录：' + v.prerequisites.phases.join('、'));
    requireFact(!v.openCount, '请先处理结束项目内全部问题。');
    requireFact(['zero', 'confirmed'].includes(v.prerequisites.materials.state), '请先核实并确认项目应确认材料批次。');
  }
  const event = { action, label: labels[action], role: step[2], userId: actor, by: business.account(state).name,
    version: version + 1, at, note: action === 'accept' && !finalStage ? '' : noteText(form.note) };
  if (finalStage && action === 'submit') {
    event.handover = completion.normalizeHandover(form.handover);
    requireFact(event.handover, '请填写交付物品和数量、交付日期及参与人员。');
  }
  const nodeAction = action === 'waterNode' || action === 'waterCorrect';
  if (nodeAction) Object.assign(event, waterproof.record(v.water, action, form, nowMs));
  if (action === 'submit' && v.water) {
    const source = v.water.active[3];
    requireFact(!form.media?.length && source.media?.filter(item => item.type === 'image').length >= 3,
      '最终验收须复用第四节点至少三张现场照片。');
    event.evidenceVersion = source.version;
    event.media = source.media.map(item => ({ ...item }));
  } else if (action === 'apply' || action === 'submit' || nodeAction) {
    const history = state.stageAcceptances.filter(s => s.projectId === projectId).flatMap(s => s.history);
    validateMedia(form.media, v.stage, actor, history);
    event.media = form.media.map(item => ({ ...item }));
  }
  if (action === 'submit') {
    const required = definitions.get(stageName).checks;
    requireFact(Array.isArray(form.checked) && (!v.water || form.checked.length === required.length) &&
      required.every((_, index) => form.checked.includes(String(index))),
      '请逐项核对全部 ' + required.length + ' 项' + stageName + '检查项。');
    event.checks = required.slice();
  }
  if (action === 'accept') {
    requireFact(!v.water || v.waterApprovalReady, '请先核实本次防水送审依据。');
    requireFact(!v.openCount, '本阶段还有 ' + v.openCount + ' 项问题未处理结束，暂不能通过阶段验收。');
  }
  v.stage.history.push(event);
  v.stage.status = step[1];
  v.stage.version++;
  if (finalStage && action === 'accept') {
    v.project.status = 'completed';
    v.project.completedAt = at;
  }
}

// 本机示例的关联问题保留各版说明与依据，认可问题与通过整个阶段分别提交。
function decideIssue(state, projectId, actor, id, version, action, form, at, stageName = '拆改') {
  requireFact(business.project(state, projectId).status !== 'completed', '项目已完工，原问题记录只读。');
  const v = view(state, projectId, stageName);
  const issue = v.issues.find(row => row.id === id);
  requireFact(state.currentUserId === actor && issue && issue.version === version, '问题或账号已变化，请重新查看。');
  if (action === 'classify') {
    requireFact(v.manager && issue.status !== 'closed' && !STAGES.includes(issue.stage) && issue.stage !== '无关联阶段' &&
      (STAGES.includes(form.stage) || form.stage === '无关联阶段'), '当前不能核对此问题的阶段。');
    Object.assign(issue, { stage: form.stage, stageReviewedBy: actor, stageReviewedAt: at });
    return;
  }
  const explain = action === 'explain';
  requireFact(explain ? v.manager && issue.status === 'checking' :
    v.owner && issue.status === 'awaiting_owner' && ['agree', 'object'].includes(action), '当前不能处理该问题。');
  const note = action === 'agree' ? '主业主认可本版说明。' : noteText(form.note);
  const basis = explain ? noteText(form.basis) : '';
  issue.history.push({ version: version + 1, by: business.account(state).name, userId: actor, at, note, basis });
  issue.version++;
  issue.status = explain ? 'awaiting_owner' : action === 'agree' ? 'closed' : 'checking';
}
module.exports = { definitions, checks, masonryChecks, statuses, statusText, view, entry, apply, decideIssue };
