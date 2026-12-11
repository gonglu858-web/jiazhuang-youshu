const { STAGES } = require('./schedule-service');
const waterproof = require('./waterproof');
const completion = require('./completion');
const { validDeclaredMedia, buildCloudPath } = require('./site-media-service');
const { coordOf } = require('./site-media-persist');
const { demolitionPlan, demolitionOperations, ordinaryStages, isEvidenceResume, trialStage, evidenceWindowOpen,
  waterproofWindowMatches, ownerDecisionTrial, isTilingRecovery, tilingRecoveryDigests,
  threePersonTrial, threePersonWindowMatches, threePersonActor, threePersonClosure, pilotStageWindow, pilotStageWritable,
  singleDemolitionWorker, singleDemolitionSlot, singleDemolitionUploadId, singleDemolitionAsset } = require('./site-media-access');

const demolitionChecks = ['实际拆除范围与施工图或现场交底一致，没有漏拆、错拆。', '承重墙、梁、柱、外墙及公共区域设施没有被违规破坏。',
  '给排水、电线、燃气及排烟管道没有损坏。', '门洞、墙体开口及拆除后的尺寸符合后续砌墙和安装要求。', '建筑垃圾已清理。'];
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
const checksByStage = new Map([['拆改', demolitionChecks], ['砌墙', masonryChecks], ['水电隐蔽工程', utilitiesChecks], ['泥瓦铺贴', tilingChecks], ['木工施工', carpentryChecks]]);
checksByStage.set(waterproof.name, waterproof.checks);
checksByStage.set('油漆施工', [
  '腻子、底漆和面漆的品牌、型号、颜色及批次与项目约定一致。',
  '施工前基层牢固、干燥，没有明显空鼓和开裂；石膏板接缝、钉眼及阴阳角已经处理。',
  '腻子层平整、牢固，没有粉化、起皮和明显裂缝。',
  '墙面、顶面打磨平整，阴阳角顺直，没有明显砂纸痕和凹凸。',
  '底漆和面漆按照约定的施工遍数完成，每道工序干燥后再进行下一道。',
  '完成面的颜色和光泽基本一致，没有透底、漏刷、流坠、刷纹、起泡和脱皮。',
  '墙面和顶面干燥后没有明显裂缝、污渍、色差及修补痕迹。',
  '门窗、瓷砖、开关插座、灯位及其他成品没有被涂料污染，边缘收口整齐。',
  '按房间拍摄基层、腻子、底漆和面漆完成情况，并记录发现的问题及整改结果。'
]);
checksByStage.set('美缝', [
  '美缝剂的品牌、类型、颜色和批次与项目约定一致，正式施工前完成颜色样板确认。',
  '施工前瓷砖及砖缝已经达到材料要求的干燥条件。',
  '砖缝内的水泥、灰尘、油污和积水已经清理，清缝深度满足所用材料要求。',
  '美缝填充连续、饱满，没有明显漏打、断点、气泡、凹陷和开裂。',
  '美缝表面平滑，宽度基本一致，十字交接、阴阳角和收尾位置处理完整。',
  '同一区域颜色和光泽基本一致，砖面没有明显残胶、污染、划伤和崩边。',
  '墙地转角、门槛、管根及需要伸缩的位置，按照设计和材料要求使用适合的填缝或密封材料。',
  '达到规定固化时间后，美缝没有明显脱落、松动和软化；固化前避免踩踏、沾水和污染。',
  '按房间拍摄颜色样板、清缝情况、完成效果和问题整改结果。'
]);
checksByStage.set('安装与收口', [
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
]);
checksByStage.set('保洁', [
  '施工工具、包装、剩余材料及装修垃圾已经清理，公共通道和电梯等区域没有遗留垃圾。',
  '墙面、顶面、地面、瓷砖、木地板和踢脚线表面没有明显积灰和污渍。',
  '涂料、胶渍、水泥和保护膜等施工残留已经清除，没有因清洁造成划伤、腐蚀或掉色。',
  '门窗、玻璃、窗槽、柜体、抽屉及台面内外清洁，没有明显灰尘和杂物。',
  '马桶、台盆、龙头、镜面、花洒和地漏清洁，排水口没有被清洁垃圾堵塞。',
  '灯具、开关插座面板、电器表面和空调风口清洁，没有积灰、水渍及清洁剂残留。',
  '清洁完成后，各房间能够正常进入和检查，检修口、开关、插座、地漏及设备没有被遮挡。',
  '保洁时发现的划伤、裂缝、松动、渗漏和其他施工问题，需要拍照并转为现场问题，不能用清洁处理代替整改。',
  '按房间拍摄保洁后的全景和重点位置，记录遗留物品、未完成区域及问题整改结果。'
]);
checksByStage.set(completion.name, completion.checks);
const next = { apply: 'applied', sendBack: 'working', submit: 'review', accept: 'passed', reject: 'returned', arrange: 'working' };
const hasText = (s, limit) => typeof s === 'string' && s.trim().length > 0 && s.length <= limit;

function stageAssetMatches(asset, row, item) {
  return asset && asset._id === item?.id && asset.mediaType === item.type && asset.capturedAt === item.capturedAt &&
    asset.projectId === row.projectId && asset.recordId === row._id && asset.stage === row.stage &&
    asset.mode === 'stageAcceptance' && asset.stageVersion === row.version - 1 && asset.operation === row.operation &&
    asset.requestId === row.requestId && asset.ownerUserId === row.userId && asset.source === 'camera' &&
    asset.status === 'confirmed' && asset.finalization?.state === 'confirmed' &&
    asset.frozen?.detection?.verdict === 'pass' && hasText(asset.finalFileID, 300);
}
const waterproofAssetMatches = (asset, row, item) => row?.stage === waterproof.name && stageAssetMatches(asset, row, item);

function waterproofDecisionPlan(trial, operation, version) {
  const window = trial.evidenceWindow;
  const plan = demolitionPlan(trial, operation, version);
  if (window.originalDecisionBatchId === undefined) return plan;
  if (window.startVersion !== 6 || window.steps.length !== 1 || window.steps[0] !== 'decision' ||
      typeof window.originalDecisionBatchId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(window.originalDecisionBatchId)) return null;
  const original = demolitionPlan({ ...trial, batchId: window.originalDecisionBatchId }, operation, version);
  // 新填表单使用本窗编号，只有主动续交本机已存的原笔才选用承接编号。
  return plan && original && original.requestId !== plan.requestId ? { ...plan, originalRequestId: original.requestId } : plan;
}

async function readWaterproofRows(items, read, tx) {
  if (!tx) return Promise.all(items.map(read));
  const rows = [];
  for (const item of items) rows.push(await read(item));
  return rows;
}

function ordinaryStageState(project, member, userId, stage) {
  const definition = ordinaryStages.get(stage);
  if (!definition || !Array.isArray(member?.roles)) return null;
  const { prefix, trade } = definition;
  const version = project[prefix + 'Version'] ?? 0;
  const status = project[prefix + 'Status'] ?? 'working';
  if (!Number.isSafeInteger(version) || version < 0 || !Object.values(next).includes(status) ||
      (version === 0 ? project[prefix + 'Version'] != null || project[prefix + 'Status'] != null : !project[prefix + 'Status']) ||
      (status === 'review' && !hasText(project[prefix + 'Submitter'], 160))) return null;
  const owner = member.roles.includes('主业主') && project.primaryOwnerUserId === userId;
  const manager = member.roles.includes('管家');
  const worker = member.roles.includes('师傅') && member.trades?.includes(trade);
  const decide = owner && status === 'review' && project[prefix + 'Submitter'] !== userId;
  const actions = { apply: Boolean(worker && status === 'working'), submit: manager && status === 'applied',
    sendBack: manager && status === 'applied', arrange: manager && status === 'returned', accept: decide, reject: decide };
  if (stage === completion.name) {
    return { version, status, owner, manager, worker: false, actions: {
      apply: false, sendBack: false, arrange: false,
      submit: manager && ['working', 'returned'].includes(status), accept: decide, reject: decide
    } };
  }
  if (stage === waterproof.name) {
    const nodes = version === 0 ? [] : project.waterproofNodes;
    if (!Array.isArray(nodes) || nodes.length > 5 || !nodes.every((n,i) => n?.nodeIndex === i &&
        Number.isSafeInteger(n.occurredMs) && Number.isSafeInteger(n.version) && n.version > 0 && n.version <= version &&
        typeof n.eventId === 'string' && (![1,4].includes(i) || ['passed','failed'].includes(n.outcome)))) return null;
    const progress = waterproof.fromActive(nodes);
    const inspect = actions.submit;
    actions.waterNode = !!(inspect && progress.next);
    actions.waterCorrect = inspect && progress.editable.length > 0;
    actions.submit = inspect && progress.ready;
    actions.accept = decide && (progress.ready || progress.legacyReady);
  }
  return { version, status, owner, manager, worker, actions };
}

function stageEntry(project, member, userId, issuesWritable, stage = '拆改') {
  const state = ordinaryStageState(project, member, userId, stage);
  if (!state) return '';
  if (state.status === 'passed') return 'result';
  if (!issuesWritable || project.stageAcceptanceWriteMode !== 'ready') return 'progress';
  const { actions } = state;
  if (actions.apply) return state.version === 0 ? 'apply' : 'reapply';
  if (actions.submit || actions.waterNode) return 'inspect';
  if (actions.arrange) return 'arrange';
  if (actions.accept) return 'review';
  return 'progress';
}

function ownerReviewTasks(project, member, userId) {
  if (project.stageAcceptanceWriteMode !== 'ready') return [];
  return STAGES.flatMap(stage => {
    const state = ordinaryStageState(project, member, userId, stage);
    return state?.actions.reject ? [{ id: stage, title: stage, version: state.version }] : [];
  });
}

function ownerReviewOpen(p, trial, atMs, prefix) {
  const window = trial.ownerReviewWindow;
  return Number.isSafeInteger(window.startsAtMs) && Number.isSafeInteger(window.endsAtMs) &&
    window.endsAtMs - window.startsAtMs <= 30 * 60 * 1000 && window.startsAtMs <= atMs && atMs < window.endsAtMs &&
    [window.issueEpoch, window.scheduleEpoch].every(epoch => Number.isSafeInteger(epoch) && epoch >= 0) &&
    window.issueEpoch === p.issueEpoch && window.scheduleEpoch === p.scheduleEpoch &&
    p.issueSchemaVersion === 1 && p.scheduleSchemaVersion === 1 &&
    p.issueWriteMode === 'maintenance' && p.scheduleWriteMode === 'maintenance' &&
    p.stageAcceptanceWriteMode === 'ready' && p[prefix + 'Submitter'] === trial.managerUserId &&
    p[prefix + 'Version'] === 2 && p[prefix + 'Status'] === 'review';
}

function createStageService({ db, get, add, update, transaction, at, check, hash, audit, projectAccess, issueService, config, storage, now,
  inspectTilingPhoto, observeFinal, pilot = false, postPilotPhoto, pilotPhotoBoundaries }, stage = '拆改') {
  const { prefix } = ordinaryStages.get(stage);
  const finalStage = stage === completion.name;
  const checks = checksByStage.get(stage);
  const trial = config?.demolitionTrial;
  const single = pilot ? config.pilotAdmission.singleDemolition : null;
  const tilingRecovery = stage === '泥瓦铺贴' && isTilingRecovery(trial);
  const threePerson = threePersonTrial(trial);
  const threePersonWindow = stage === threePerson?.stage;
  const trialBatchField = prefix + 'TrialBatchId';
  const trialClosureField = prefix + 'Closure';
  async function access(projectId, actor, tx) {
    const { project, member } = await projectAccess(projectId, actor, tx);
    check(member?.status === 'active' && ['ready', 'maintenance'].includes(project.stageAcceptanceWriteMode),
      'NO_ACCESS', '该项目未开通阶段验收或当前成员已退出。');
    const state = ordinaryStageState(project, member, actor.user._id, stage);
    check(state, 'STAGE_STATE_UNKNOWN', '无法核实阶段验收进度。');
    const { version, status, owner, manager, worker, actions } = state;
    if (single) {
      check(await singleDemolitionWorker(project, member, actor.user._id, config, get, tx),
        'NO_ACCESS', '仅原排工的在册拆改师傅可办理。');
      check(version === 0 && status === 'working' || version === 1 && status === 'applied',
        'STAGE_STATE_CONFLICT', '原拆改阶段已离开本批范围。');
      for (const op of Object.keys(actions)) actions[op] = op === 'apply' && version === 0 && actions[op];
    }
    const trialDigests = threePersonWindow || pilot ? new Set() : null;
    let trialPlan = null, rejectPlan = null;
    if (config?.demolitionTrial != null) {
      const t = config.demolitionTrial;
      const authorized = threePersonWindow ? threePersonActor(t, member, actor.user._id) :
        (worker && actor.user._id === t.workerUserId) || (manager && actor.user._id === t.managerUserId) ||
        (owner && actor.user._id === t.ownerUserId);
      check(projectId === t.projectId && authorized, 'NO_ACCESS', '当前成员或岗位不属于本批验收。');
      if (threePersonWindow) {
        check(threePersonWindowMatches(project, t, now().getTime()), 'STAGE_STATE_CONFLICT', '本批验收已到期或项目基线已变化。');
        const scopedHistory = (await (tx || db).collection('stage_acceptance_history').where({ projectId, stage }).limit(4).get()).data;
        check(scopedHistory?.length === version, 'STAGE_STATE_CONFLICT', '验收历史条数与本批版本不一致。');
      }
      if (t.route === 'waterproofResume') {
        check(stage === waterproof.name && waterproofWindowMatches(project, t, now().getTime()),
          'STAGE_STATE_CONFLICT', '防水取证窗口已到期或项目基线已变化。');
        const progress = waterproof.fromActive(project.waterproofNodes || []);
        for (const op of Object.keys(actions)) {
          const plan = waterproofDecisionPlan(t, op, version);
          actions[op] = !!(actions[op] && plan?.userId === actor.user._id &&
            (op !== 'waterNode' || progress.next?.index === plan.nodeIndex));
          if (actions[op] && op === 'reject') rejectPlan = plan;
          else if (actions[op]) trialPlan = plan;
        }
        return { project, membershipVersion: member.version, status, version, actions, trialPlan, rejectPlan };
      }
      const operations = demolitionOperations(t, status === 'returned' ? 'reject' : 'accept');
      if (ownerDecisionTrial(t)) check(version >= 2 && ((owner && actor.user._id === t.ownerUserId) ||
        (manager && actor.user._id === t.managerUserId)),
        'NO_ACCESS', '仅本批主业主和管家可以打开原验收。');
      check(version <= operations.length && status === (version === 0 ? 'working' : next[operations[version - 1]]),
        'STAGE_STATE_CONFLICT', '本项目阶段进度与本批不符。');
      for (const op of operations.slice(0, version)) {
        const prior = demolitionPlan(t, op);
        const entry = await get('stage_acceptance_history', prior.eventId, tx);
        check(entry?.projectId === projectId && entry.stage === stage && entry.operation === op &&
          entry.version === prior.version + 1 && entry.status === next[op] && entry.userId === prior.userId && entry.requestId === prior.requestId &&
          Array.isArray(entry.media) && entry.media.length === prior.photos.length &&
          prior.photos.every((p, i) => entry.media[i]?.id === p.uploadId && entry.media[i].type === 'image'),
        'STAGE_STATE_CONFLICT', '前一笔验收历史不属于本批。');
        if (threePersonWindow) check(entry.role === ({ apply: '师傅', submit: '管家' }[op] || '主业主'),
          'STAGE_STATE_CONFLICT', '前一笔验收岗位不符。');
        if (['apply', 'submit'].includes(op) && (threePersonWindow || t.ownerReviewWindow != null ||
          ['masonryRead', 'utilitiesRead', 'utilitiesResume', 'tilingResume','carpentryResume'].includes(t.route))) {
          check(entry.status === next[op] && (op !== 'submit' ||
            (entry.checks?.length === checks.length && checks.every((c, i) => threePersonWindow ? entry.checks[i] === c : entry.checks.includes(c)))),
          'STAGE_STATE_CONFLICT', '原验收检查记录不完整。');
          for (const photo of entry.media) {
            const a = await get('media_assets', photo.id, tx);
            check(a?.projectId === projectId && a.recordId === entry._id && a.status === 'confirmed' &&
              a.mode === 'stageAcceptance' && a.stage === stage && a.stageVersion === prior.version &&
              a.ownerUserId === prior.userId && a.requestId === prior.requestId && a.operation === op &&
              a.source === 'camera' && a.mediaType === 'image' && a.capturedAt === photo.capturedAt &&
              a.frozen?.detection?.verdict === 'pass' && a.finalization?.state === 'confirmed' && hasText(a.finalFileID, 300),
            'STAGE_STATE_CONFLICT', '原现场照片绑定不完整。');
            if (threePersonWindow) {
              check(a.cloudPath === prior.photos.find(p => p.uploadId === photo.id)?.cloudPath &&
                typeof a.frozen.sha256 === 'string' && /^[a-f0-9]{64}$/.test(a.frozen.sha256) && !trialDigests.has(a.frozen.sha256),
              'STAGE_STATE_CONFLICT', '本批现场照片绑定或内容不符。');
              trialDigests.add(a.frozen.sha256);
            }
          }
        }
      }
      for (const op of Object.keys(actions)) {
        const plan = demolitionPlan(t, op);
        actions[op] = !!(actions[op] && plan?.userId === actor.user._id && plan.version === version);
        if (actions[op]) {
          if ((threePersonWindow || ownerDecisionTrial(t)) && op === 'reject') rejectPlan = plan;
          else trialPlan = plan;
        }
      }
    }
    return { project, membershipVersion: member.version, status, version, owner, actions, trialPlan, rejectPlan, trialDigests };
  }
  async function recipientProblem(project, submitter, tx) {
    const id = project.primaryOwnerUserId;
    if (!hasText(id, 160)) return '请先邀请实际主业主并核准入组，再送审。';
    if (id === submitter) return '送审人与主业主须使用不同微信账号，请由另一位在册管家送审。';
    const member = await get('project_members', 'm_' + hash(project._id + ':' + id).slice(0, 40), tx);
    const account = await get('users', id, tx);
    return account?.status === 'active' && member?.status === 'active' && member.userId === id &&
      member.projectId === project._id && Array.isArray(member.roles) && member.roles.includes('主业主')
      ? '' : '主业主账号或在册资格待核实，请先核对项目成员。';
  }
  function writable(v) {
    if (pilot) {
      check(pilotStageWritable(v.project, config, now().getTime()), 'STAGE_NOT_WRITABLE', '本批试点验收已停写或到期。');
      return;
    }
    const trial = config?.demolitionTrial, window = trial?.ownerReviewWindow;
    if (threePersonWindow) {
      check(v.project.stageAcceptanceWriteMode === 'ready' && (v.trialPlan || v.rejectPlan) &&
        threePersonWindowMatches(v.project, trial, now().getTime()), 'STAGE_NOT_WRITABLE', '本批验收已停写、到期或当前角色没有待办。');
      return;
    }
    if (trial?.route === 'waterproofResume') {
      check(stage === waterproof.name && v.project.stageAcceptanceWriteMode === 'ready' &&
        (v.trialPlan || v.rejectPlan) && waterproofWindowMatches(v.project, trial, now().getTime()),
        'STAGE_NOT_WRITABLE', '本次防水操作已停写或当前角色没有待办。');
      return;
    }
    if (isEvidenceResume(trial)) {
      check(stage === trialStage(trial) && v.trialPlan && evidenceWindowOpen(v.project, trial, now().getTime()),
        'STAGE_NOT_WRITABLE', '本次阶段取证已停写、到期或项目状态已变化。');
      return;
    }
    if (window != null) {
      check(ownerReviewOpen(v.project, trial, now().getTime(), prefix) && v.trialPlan?.operation === 'accept',
      'STAGE_NOT_WRITABLE', '主业主续验未开启、已到期或原项目状态已变化。');
      return;
    }
    issueService.assertIssueWritable(v.project);
    check(v.project.stageAcceptanceWriteMode === 'ready', 'STAGE_NOT_WRITABLE', '阶段验收已停写。');
  }
  async function scan(name, where, visit) {
    for (let skip = 0; ; skip += 50) {
      const result = await db.collection(name).where(where).orderBy('_id', 'asc').skip(skip).limit(50).get();
      check(Array.isArray(result?.data), 'STAGE_STATE_UNKNOWN', '无法核实阶段记录，请稍后重读。');
      const rows = result.data;
      for (const row of rows) visit(row);
      if (rows.length < 50) return;
    }
  }
  async function blockers(projectId) {
    const rows = [];
    await scan('issues', { projectId }, issue => {
      if (issue.status === 'closed') return;
      const known = STAGES.includes(issue.stage) || issue.stage === '无关联阶段';
      if (finalStage || !known || issue.stage === stage) rows.push({ id: issue._id, title: issue.title,
        reason: known ? issue.stage + '问题未结束' : '待管家核对阶段' });
    });
    return rows;
  }
  async function stageHistoryAt(projectId, name, version) {
    const { data } = await db.collection('stage_acceptance_history')
      .where({ projectId, stage: name, version }).limit(2).get();
    return data?.length === 1 ? data[0] : null;
  }
  async function verifyWaterproofEvidence(project, submission, tx, observed) {
    const nodes = project.waterproofNodes;
    if (!submission || submission.projectId !== project._id || submission.stage !== waterproof.name ||
        submission.userId !== project.waterproofSubmitter || submission.status !== 'review' ||
        !Array.isArray(nodes) || ![4, 5].includes(nodes.length)) return null;
    const rows = await readWaterproofRows(nodes, async snapshot => {
      if (!hasText(snapshot?.eventId, 160)) return null;
      const row = await get('stage_acceptance_history', snapshot.eventId, tx);
      if (row?.projectId !== project._id || row.stage !== waterproof.name || row.version !== snapshot.version ||
          !['waterNode', 'waterCorrect'].includes(row.operation) || !hasText(row.userId, 160) ||
          !row.node || row.node.nodeIndex !== snapshot.nodeIndex || row.node.occurredMs !== snapshot.occurredMs ||
          row.node.outcome !== snapshot.outcome || row.node.secondCoat !== snapshot.secondCoat) return null;
      return row;
    }, tx);
    if (!completion.hasWaterproofEvidence(submission, rows.map(row => row && { ...row.node,
      version: row.version, role: row.role }))) return null;
    const photos = row => Array.isArray(row.media) ? row.media.filter(item => item?.type === 'image') : [];
    const lastPhotos = photos(rows.at(-1));
    const reviewPhotos = photos(submission);
    if (reviewPhotos.length !== lastPhotos.length || !lastPhotos.every((item, index) =>
      item.id === reviewPhotos[index].id && item.capturedAt === reviewPhotos[index].capturedAt)) return null;
    const evidence = new Map(), coordinates = new Set();
    for (const row of rows) {
      const items = photos(row);
      if (items.length < 3) return null;
      const assets = await readWaterproofRows(items, item => hasText(item.id, 160) && get('media_assets', item.id, tx), tx);
      const digests = new Set();
      for (const [index, asset] of assets.entries()) {
        const item = items[index];
        if (!waterproofAssetMatches(asset, row, item) || !hasText(asset.finalCloudPath, 500) ||
            !config?.envId || asset.finalFileID !== coordOf(config, asset.finalCloudPath) ||
            evidence.has(asset._id) || coordinates.has(asset.finalFileID)) return null;
        const fingerprint = JSON.stringify([asset.finalFileID, asset.attemptId,
          asset.frozen.sha256, asset.frozen.length, asset.frozen.contentType]);
        if (tx) {
          if (observed?.get(asset._id) !== fingerprint) return null;
          digests.add(asset.frozen.sha256);
        }
        evidence.set(asset._id, fingerprint);
        coordinates.add(asset.finalFileID);
      }
      if (!tx) {
        if (typeof observeFinal !== 'function') return null;
        try {
          const readbacks = await Promise.all(assets.map(observeFinal));
          for (const [index, item] of readbacks.entries()) {
            if (item?.verified !== true || item.sha256 !== assets[index].frozen.sha256) return null;
            digests.add(item.sha256);
          }
        } catch {
          return null;
        }
      }
      if (digests.size < 3) return null;
    }
    return tx && observed?.size !== evidence.size ? null : evidence;
  }
  async function pendingStages(project) {
    const phases = STAGES.filter(name => name !== completion.name);
    let waterproofProof;
    const passed = await Promise.all(phases.map(async name => {
      const { prefix } = ordinaryStages.get(name);
      const version = project[prefix + 'Version'], submitter = project[prefix + 'Submitter'];
      const status = project[prefix + 'Status'];
      if (status !== 'passed' || !Number.isSafeInteger(version) || version < 3 ||
          !hasText(submitter, 160)) return false;
      const [submission, approval] = await Promise.all([stageHistoryAt(project._id, name, version - 1),
        stageHistoryAt(project._id, name, version)]);
      if (!completion.hasStageApproval(version, status, submission, approval) ||
          submission.userId !== submitter || submission.status !== 'review' || approval.status !== 'passed') return false;
      if (name !== waterproof.name) return true;
      const evidence = await verifyWaterproofEvidence(project, submission);
      if (!evidence) return false;
      waterproofProof = { version, submissionId: submission._id, approvalId: approval._id, evidence };
      return true;
    }));
    return { phases: phases.filter((_, index) => !passed[index]), waterproofProof };
  }
  async function verifyWaterproofApproval(project, proof, tx) {
    if (!proof || project.waterproofVersion !== proof.version) return false;
    const submission = await get('stage_acceptance_history', proof.submissionId, tx);
    const approval = await get('stage_acceptance_history', proof.approvalId, tx);
    return completion.hasStageApproval(proof.version, project.waterproofStatus, submission, approval) &&
      approval.projectId === project._id && approval.stage === waterproof.name && approval.status === 'passed' &&
      !!(await verifyWaterproofEvidence(project, submission, tx, proof.evidence));
  }
  const pilotPhotoPath = asset => asset.tempCloudPath ?? asset.cloudPath;
  const permitGeneration = asset => asset.pilotPermitGeneration ?? 0;
  function originalSlot(asset, projectId, actor, requestId) {
    return singleDemolitionAsset(asset, single) && asset.projectId === projectId &&
      asset.ownerOpenid === actor.user.openid && asset.requestId === requestId && !asset.recordId;
  }
  async function checkFirstSlot(projectId, actor, requestId, tx) {
    const first = await get('media_assets', singleDemolitionUploadId(projectId, 0), tx);
    check(originalSlot(first, projectId, actor, requestId),
      'STAGE_STATE_CONFLICT', '本批仅收取原申请号的三张照片。');
  }
  async function pilotPhoto(event, actor, tx) {
    const { projectId, expectedVersion, operation, requestId, uploadId } = event;
    const v = await access(projectId, actor, tx);
    writable(v);
    check(hasText(uploadId, 160), 'BAD_INPUT', '原照片编号无效。');
    const a = await get('media_assets', uploadId, tx);
    check(['apply', 'submit'].includes(operation) && v.version === expectedVersion && v.actions[operation] &&
      a?.pilotStage === true && a.projectId === projectId && a.ownerUserId === actor.user._id &&
      a.ownerOpenid === actor.user.openid && a.stage === stage && a.stageVersion === expectedVersion &&
      a.operation === operation && a.requestId === requestId && a.mediaType === 'image' && a.source === 'camera' && !a.recordId,
    'MEDIA_INTENT_BINDING_MISMATCH', '照片与本人本阶段申请不符。');
    if (single) {
      check(originalSlot(a, projectId, actor, requestId), 'NO_ACCESS', '照片不属于本批三个名额。');
      await checkFirstSlot(projectId, actor, requestId, tx);
    }
    return a;
  }
  async function recoverPilotPhoto(event, actor) {
    const original = await pilotPhoto(event, actor);
    check(original.photoSha256 === event.photoSha256, 'MEDIA_FACT_MISMATCH', '原照片内容与上传许可不符。');
    const path = pilotPhotoPath(original), fileID = coordOf(config, path);
    const reply = (a, recoveryAction) => ({ projectId: a.projectId, requestId: a.requestId, uploadId: a._id,
      cloudPath: pilotPhotoPath(a), permitGeneration: permitGeneration(a), reused: true, recoveryAction });
    if (original.pilotPhotoReceived === true) return reply(original, 'confirm');
    const observedAt = now().getTime();
    let fact;
    try { fact = await pilotPhotoBoundaries?.readPilotOriginal({ fileID, cloudPath: path, maxBytes: original.declared.bytes }); }
    catch { /* 无法取得可信事实时保留原笔。 */ }
    const source = fact?.source, missing = fact?.missingObject;
    const present = fact?.factsAvailable === true && fact.exists !== false && source?.cloudPath === path &&
      (source.fileID === fileID || (source.env === config.envId && source.bucket === config.bucket)) &&
      Buffer.isBuffer(fact.bytes) && fact.bytes.length === original.declared.bytes && hash(fact.bytes) === original.photoSha256;
    const absent = fact?.exists === false && fact.factsAvailable === true && missing?.env === config.envId &&
      missing.bucket === config.bucket && missing.cloudPath === path;
    return transaction(async tx => {
      const a = await pilotPhoto(event, actor, tx);
      check(a.expiresAt === original.expiresAt && pilotPhotoPath(a) === path && permitGeneration(a) === permitGeneration(original) &&
        a.photoSha256 === original.photoSha256 && a.pilotDelivery === original.pilotDelivery,
      'UPLOAD_UNKNOWN', '原照片收件状态已变化，请重新核对。');
      if (present) {
        await update('media_assets', a._id, { pilotPhotoReceived: true, pilotDelivery: 'received' }, tx);
        return reply(a, 'confirm');
      }
      check(absent && a.pilotDelivery === 'notReceived', 'UPLOAD_UNKNOWN', '原照片收件结果待核实，已保留原编号和文件。');
      const stamp = now().getTime();
      if (stamp < Date.parse(a.expiresAt)) return reply(a, 'upload');
      check(observedAt >= Date.parse(a.expiresAt), 'UPLOAD_UNKNOWN', '原许可刚到期，请重新核实原对象。');
      const generation = permitGeneration(a) + 1;
      const renewed = { pilotPermitGeneration: generation,
        tempCloudPath: a.cloudPath.replace(/(\.[^.]+)$/, `-g${generation}$1`),
        expiresAt: new Date(Math.min(stamp + 30 * 60000, pilotStageWindow(config).endsAtMs)).toISOString() };
      await update('media_assets', a._id, renewed, tx);
      return reply({ ...a, ...renewed }, 'upload');
    });
  }
  async function receivePilotPhoto(event, actor) {
    const { projectId, uploadId, photoBase64 } = event;
    check(hasText(uploadId, 160) && typeof photoBase64 === 'string' && photoBase64.length <= 4 * Math.ceil(512 * 1024 / 3),
      'BAD_INPUT', '现场照片超过 512 KiB 或编号无效。');
    const bytes = Buffer.from(photoBase64, 'base64');
    const { asset, end } = await transaction(async tx => {
      const a = await pilotPhoto(event, actor, tx);
      check((event.permitGeneration ?? 0) === permitGeneration(a), 'MEDIA_INTENT_EXPIRED', '旧照片收件许可已失效。');
      check(bytes.length === a.declared.bytes && bytes.length > 0 && bytes.toString('base64') === photoBase64 &&
        hash(bytes) === a.photoSha256, 'MEDIA_FACT_MISMATCH', '原照片内容与上传许可不符。');
      const end = Math.min(Date.parse(a.expiresAt), pilotStageWindow(config).endsAtMs);
      if (a.pilotPhotoReceived !== true) {
        check(now().getTime() < end, 'MEDIA_INTENT_EXPIRED', '现场照片收件许可已到期。');
        check(a.pilotDelivery === undefined || a.pilotDelivery === 'notReceived', 'UPLOAD_UNKNOWN', '请先按原号核实照片收件结果。');
        await update('media_assets', uploadId, { pilotDelivery: 'sending' }, tx);
      }
      return { asset: a, end };
    });
    const reply = { projectId, uploadId, outcome: 'received' };
    if (asset.pilotPhotoReceived === true) return reply;
    if (single) await pilotPhoto(event, actor);
    const start = now().getTime();
    const post = postPilotPhoto || require('./cos-photo-form').postPhoto;
    let status;
    try { status = start < end ? await post({ bucket: config.bucket, key: pilotPhotoPath(asset), bytes, start, end }) : 410; }
    catch { /* 响应未知时由原对象回读核实。 */ }
    const received = status === 204;
    const refused = status === 403 || status === 410;
    await transaction(async tx => {
      const live = single ? await pilotPhoto(event, actor, tx) : await get('media_assets', uploadId, tx);
      if (live?.pilotDelivery === 'sending' && permitGeneration(live) === permitGeneration(asset)) {
        await update('media_assets', uploadId, received ? { pilotPhotoReceived: true, pilotDelivery: 'received' } :
          { pilotDelivery: refused ? 'notReceived' : 'uncertain' }, tx);
      }
    });
    check(received, status === 410 ? 'MEDIA_INTENT_EXPIRED' : refused ? 'UPLOAD_REFUSED' : 'UPLOAD_UNKNOWN',
      status === 410 ? '现场照片收件许可已到期。' : refused ? '存储明确未收件，请继续原笔。' : '照片收件结果待核对，请继续原笔。');
    return reply;
  }

  return async (event, actor) => {
    const { projectId, requestId, expectedVersion, operation } = event;
    const userId = actor.user._id;
    if (event.action !== 'getDemolitionAcceptance') check(event.expectedActor === userId,
      'NO_ACCESS', '当前微信账号与打开验收页时不一致。');
    if (pilot && event.action === 'receiveDemolitionPhoto') return receivePilotPhoto(event, actor);
    if (pilot && event.action === 'prepareDemolitionMedia' && event.resumePhoto === true) return recoverPilotPhoto(event, actor);
    if (event.action === 'stopDemolitionOwnerReview') {
      const t = config?.demolitionTrial;
      check((threePersonWindow || t?.ownerReviewWindow != null || ['utilitiesResume','tilingResume','carpentryResume','waterproofResume'].includes(t?.route)) && projectId === t.projectId, 'ENTRY_DISABLED', '当前没有开放续验收尾。');
      if (threePersonWindow) check(event.expectedBatchId === t.batchId, 'STAGE_STATE_CONFLICT', '项目已切换验收窗口，请核对当前批次。');
      return transaction(async tx => {
        const { project, member } = await projectAccess(projectId, actor, tx);
        const manager = userId === t.managerUserId && member?.roles.includes('管家');
        const primary = userId === t.ownerUserId && project.primaryOwnerUserId === userId && member?.roles.includes('主业主');
        check(member?.status === 'active' && (manager || primary), 'NO_ACCESS', '仅本批管家或主业主可停止续验。');
        if (t.route === 'waterproofResume') check(project.waterproofWindowId === t.batchId,
          'STAGE_STATE_CONFLICT', '项目已切换防水窗口，请核对当前批次。');
        const closure = threePersonWindow ? threePersonClosure(project, t, member, userId) : null;
        if (threePersonWindow) check(closure,
          'STAGE_STATE_CONFLICT', '项目已切换验收窗口，请核对当前批次。');
        const mode = project.stageAcceptanceWriteMode;
        check(['maintenance', 'ready'].includes(mode), 'STAGE_STATE_CONFLICT', '无法核对阶段开关。');
        if (mode === 'ready') {
          await update('projects', projectId, { stageAcceptanceWriteMode: 'maintenance' }, tx);
          const action = threePersonWindow ? 'stageAcceptance.stop' + threePerson.api + 'Evidence' : t.route === 'waterproofResume' ? 'stageAcceptance.stopWaterproofEvidence' :
            t.route === 'carpentryResume' ? 'stageAcceptance.stopCarpentryEvidence' :
            t.route === 'tilingResume' ? 'stageAcceptance.stopTilingEvidence' :
            t.route === 'utilitiesResume' ? 'stageAcceptance.stopUtilitiesEvidence' : 'stageAcceptance.stopOwnerReview';
          await audit(tx, actor.user, primary ? '主业主' : '管家', action, projectId, null,
            { version: project[prefix + 'Version'] ?? 0, stageAcceptanceWriteMode: mode, batchId: t.batchId },
            { stageAcceptanceWriteMode: 'maintenance' });
        }
        return { projectId, stageAcceptanceWriteMode: 'maintenance', changed: mode === 'ready',
          ...(closure ? { actorUserId: userId, [trialBatchField]: t.batchId, [trialClosureField]: { ...closure, stage: 'maintenance' } } : {}) };
      });
    }
    const identity = [projectId, userId, requestId];
    if (stage !== '拆改') identity.push(stage);
    const eventId = 'sa_' + hash(JSON.stringify(identity)).slice(0, 40);
    if (event.action === 'getDemolitionAcceptance') {
      if (threePersonWindow && now().getTime() >= trial.evidenceWindow.endsAtMs) {
        const { project, member } = await projectAccess(projectId, actor);
        const closure = threePersonClosure(project, trial, member, userId);
        check(closure, 'STAGE_STATE_CONFLICT', '本批验收已到期或项目基线已变化。');
        return { projectId, actorUserId: userId, name: project.name, [trialBatchField]: trial.batchId,
          [trialClosureField + 'Only']: true, [trialClosureField]: closure };
      }
        const initial = await access(projectId, actor);
        const history = [];
        await scan('stage_acceptance_history', { projectId, stage }, row => history.push({
          version: row.version, action: row.operation, role: row.role, by: '成员 ' + row.userId.slice(-6),
          at: row.createdAt, note: row.note, checks: row.checks, media: row.media,
          ...(finalStage && row.operation === 'submit' ? { handover: row.handover } : {}),
          ...(stage === waterproof.name ? row.node : {}),
          ...(row.evidenceVersion ? { evidenceVersion: row.evidenceVersion } : {}),
          ...(row.userId === userId ? { ownRequestId: row.requestId } : {}) }));
        const issues = await blockers(projectId);
        const phases = finalStage ? (await pendingStages(initial.project)).phases : [];
        let waterEvidenceReady = true;
        if (stage === waterproof.name && initial.actions.accept) {
          const submission = await stageHistoryAt(projectId, stage, initial.version);
          waterEvidenceReady = !!(await verifyWaterproofEvidence(initial.project, submission));
        }
        const submitBlocked = initial.actions.submit ? await recipientProblem(initial.project, userId) : '';
        const v = await access(projectId, actor);
        check(v.project.issueEpoch === initial.project.issueEpoch && v.version === initial.version,
          'STAGE_STATE_CONFLICT', '读取期间项目问题或验收进度已变化，请重新读取。');
        history.sort((a, b) => a.version - b.version);
        check(history.length === v.version && history.every((h, i) => h.version === i + 1),
          'STAGE_STATE_UNKNOWN', '验收历史不完整。');
        if (single && v.version === 1) check(history[0].action === 'apply' && history[0].role === '师傅' &&
          history[0].ownRequestId && history[0].media.length === 3,
        'STAGE_STATE_UNKNOWN', '本批原申请回执不完整。');
        let allowed = true;
        try { writable(v); } catch { allowed = false; }
        if (!waterEvidenceReady) {
          v.actions.accept = false;
          if (v.trialPlan?.operation === 'accept') v.trialPlan = null;
        }
        let canRecoverWaterproofRework = false;
        if (allowed && !trial && stage === waterproof.name && v.owner && v.actions.arrange) {
          const submission = history[v.version - 2], rejection = history[v.version - 1];
          canRecoverWaterproofRework = submission?.action === 'submit' && submission.role === '管家' &&
            !Object.hasOwn(submission, 'ownRequestId') && rejection?.action === 'reject' && rejection.role === '主业主' &&
            hasText(rejection.ownRequestId, 160);
        }
        return { projectId, actorUserId: userId, name: v.project.name, status: v.status, version: v.version,
          history, actions: v.actions, submitBlocked, writable: allowed && (!single || v.version === 0), blockers: issues, checks,
          ...(threePersonWindow ? { [trialBatchField]: trial.batchId } : {}),
          ...(canRecoverWaterproofRework ? { canRecoverWaterproofRework } : {}),
          ...(finalStage ? { projectStatus: v.project.status,
            prerequisites: { phases, materials: completion.materialState(v.project.completionMaterials, projectId) } } : {}),
          ...(threePersonWindow || config?.demolitionTrial?.ownerReviewWindow != null || ['utilitiesResume','tilingResume','carpentryResume','waterproofResume'].includes(config?.demolitionTrial?.route) ? {
            canStopOwnerReview: v.project.stageAcceptanceWriteMode === 'ready' &&
              [config.demolitionTrial.ownerUserId, config.demolitionTrial.managerUserId].includes(userId)
          } : {}),
          ...((threePersonWindow || ownerDecisionTrial(config?.demolitionTrial) || stage === waterproof.name && config?.demolitionTrial) ? { trialRejectPlan: v.rejectPlan } : {}),
          ...(config?.demolitionTrial ? { trialPlan: v.trialPlan,
            trialViewer: threePersonWindow || stage === waterproof.name ? !!(v.trialPlan?.operation === 'accept' && allowed) :
              !['utilitiesDecision', 'carpentryDecision'].includes(config.demolitionTrial.route) && userId === config.demolitionTrial.ownerUserId && (stage === '拆改' || v.version === 2) &&
              (!isEvidenceResume(config.demolitionTrial) || evidenceWindowOpen(v.project, config.demolitionTrial, now().getTime(), true)),
            ...(config.demolitionTrial.route === 'rework' ? { trialReworkReadback:
              v.version === 4 && userId === config.demolitionTrial.workerUserId } : {}) } : {}) };
    }
    if (event.action === 'getDemolitionMedia') {
      const current = await access(projectId, actor);
      if (config?.demolitionTrial?.route === 'waterproofResume') {
        writable(current);
        check(current.trialPlan?.operation === 'accept', 'NO_ACCESS', '仅本窗主业主可核对防水历史照片。');
      } else if (config?.demolitionTrial) {
        const t = config.demolitionTrial;
        if (threePersonWindow) writable(current);
        if (isEvidenceResume(t)) check(evidenceWindowOpen(current.project, t, now().getTime(), true),
          'NO_ACCESS', '阶段取证查看已到期或项目状态已变化。');
        check(t.ownerUserId === userId && (stage === '拆改' || current.version === 2) && ['apply', 'submit'].some(op =>
          demolitionPlan(t, op).photos.some((p, i) => (stage !== '砌墙' || i === 0) && p.uploadId === event.mediaId)),
        'NO_ACCESS', '仅可查看本批指定的验收照片。');
      }
      check(hasText(event.mediaId, 160), 'BAD_INPUT', '请选择验收影像。');
      const asset = await get('media_assets', event.mediaId);
      const row = asset?.projectId === projectId && asset.mode === 'stageAcceptance' && asset.stage === stage && asset.recordId
        ? await get('stage_acceptance_history', asset.recordId) : null;
      check(asset?._id === event.mediaId && row?.projectId === projectId && row.stage === stage &&
        hasText(row.requestId, 160) && hasText(row.userId, 160) && Array.isArray(row.media) && row.media.some(m => m.id === asset._id) &&
        asset.status === 'confirmed' && asset.finalFileID, 'NO_ACCESS', '该影像未绑定本阶段。');
      if (stage === waterproof.name) {
        const version = event.historyVersion;
        check(Number.isSafeInteger(version) && version > 0 && version <= current.version &&
          waterproofAssetMatches(asset, row, row.media.find(m => m.id === event.mediaId)),
        'NO_ACCESS', '无法核实该版影像。');
        if (version !== row.version) {
          const rows = (await db.collection('stage_acceptance_history').where({ projectId, stage, version }).limit(2).get()).data;
          check(rows?.length === 1 && rows[0].operation === 'submit' && rows[0].evidenceVersion === row.version &&
            waterproof.isFinalEvidence(row.node) && rows[0].media.some(m => m.id === asset._id),
          'NO_ACCESS', '该版没有使用此影像。');
        }
      }
      const scopedPhotoHistory = ['tilingResume', 'carpentryResume'].includes(config?.demolitionTrial?.route);
      if (stage !== waterproof.name) check(Number.isSafeInteger(event.historyVersion) && event.historyVersion > 0 &&
        event.historyVersion <= current.version && event.historyVersion === row.version &&
        stageAssetMatches(asset, row, row.media.find(item => item.id === event.mediaId)),
        'NO_ACCESS', '照片与所选验收版本不符。');
      if (pilot) check(asset.pilotStage === true && row.operation === asset.operation && row.userId === asset.ownerUserId &&
        row.requestId === asset.requestId && row.version === asset.stageVersion + 1,
      'NO_ACCESS', '无法核实试点影像的版本绑定。');
      if (single) check(singleDemolitionAsset(asset, single) && row.userId === userId,
        'NO_ACCESS', '照片不属于本人首笔拆改申请。');
      if (finalStage) check(row.operation === 'submit' && asset.operation === 'submit' &&
        asset.stageVersion === row.version - 1 && asset.ownerUserId === row.userId && asset.requestId === row.requestId,
      'NO_ACCESS', '无法核实竣工影像的提交记录。');
      const temp = await storage.createTempURL({ fileID: asset.finalFileID, maxAgeSeconds: 600 });
      check(hasText(temp?.url, 8192), 'STORAGE_UNAVAILABLE', '未取得验收影像链接。');
      const latest = await access(projectId, actor);
      check(latest.membershipVersion === current.membershipVersion && latest.version === current.version,
        'NO_ACCESS', '项目成员或验收进度已变化，请重新读取。');
      if (config?.demolitionTrial && (threePersonWindow || stage === waterproof.name || finalStage)) writable(latest);
      if (scopedPhotoHistory) {
        check(evidenceWindowOpen(latest.project, config.demolitionTrial, now().getTime(), true),
          'NO_ACCESS', '验收查看窗口已结束。');
      }
      return { projectId, mediaId: asset._id, url: temp.url, historyVersion: event.historyVersion };
    }
    check(typeof requestId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(requestId) && Number.isSafeInteger(expectedVersion) && expectedVersion >= 0 &&
      (Object.hasOwn(next, operation) || (stage === waterproof.name && ['waterNode','waterCorrect'].includes(operation))), 'BAD_INPUT', '验收操作、版本或编号无效。');
    // 问题归类、问题处理和阶段保存递增同一项目的 issueEpoch。事务内复核扫描前的代次，
    // 竣工同时读取该事务里的项目材料快照，再更新同一项目文档。
    let scannedEpoch, openIssues, phases, waterproofProof, waterSubmissionId, waterEvidence;
    const gateRequired = operation === 'accept' || (finalStage && operation === 'submit');
    if (operation === 'submit' && event.action === 'saveDemolitionAcceptance') {
      const initial = await access(projectId, actor);
      // 已写原笔由事务核对，接收人后来变化不能阻断原回执。
      if (initial.actions.submit && initial.version === expectedVersion && !await get('stage_acceptance_history', eventId)) {
        const problem = await recipientProblem(initial.project, userId);
        check(!problem, 'STAGE_RECIPIENT_UNAVAILABLE', problem);
      }
    }
    if (gateRequired && event.action === 'saveDemolitionAcceptance') {
      const initial = await access(projectId, actor);
      if (!await get('stage_acceptance_history', eventId)) {
        scannedEpoch = initial.project.issueEpoch;
        openIssues = await blockers(projectId);
        if (initial.version === expectedVersion && initial.actions[operation]) {
          if (finalStage) ({ phases, waterproofProof } = await pendingStages(initial.project));
          if (stage === waterproof.name) {
            const submission = await stageHistoryAt(projectId, stage, initial.version);
            waterSubmissionId = submission?._id;
            waterEvidence = await verifyWaterproofEvidence(initial.project, submission);
          }
        }
      }
    }
    let tilingObjectState;
    if (tilingRecovery && event.action === 'prepareDemolitionMedia') {
      const current = await access(projectId, actor);
      writable(current);
      const plan = demolitionPlan(trial, operation, expectedVersion);
      const index = plan?.photos.findIndex(slot => slot.clientKey === event.clientKey) ?? -1;
      const digests = tilingRecoveryDigests(trial);
      check(index >= 0 && expectedVersion === 0 && plan.version === 0 && operation === 'apply' &&
        plan.userId === userId && plan.requestId === requestId && event.resumePhoto === true,
      'NO_ACCESS', '当前账号或原照片编号不符。');
      check(digests && event.photoSha256 === digests[index], 'PHOTO_DIGEST_MISMATCH',
        '缺少相符的原图历史摘要，请保留原笔。');
      check(event.declared?.bytes > 0 && event.declared.bytes <= 512 * 1024, 'BAD_INPUT', '原照片超过 512 KiB 或声明无效。');
      check(typeof inspectTilingPhoto === 'function', 'STAGE_STATE_CONFLICT', '当前无法核实原照片对象，请保留原笔。');
      try {
        tilingObjectState = await inspectTilingPhoto({ bucket: config.bucket, cloudPath: plan.photos[index].cloudPath });
      } catch { tilingObjectState = 'unknown'; }
      check(['absent', 'present'].includes(tilingObjectState), 'STAGE_STATE_CONFLICT', '原照片对象状态不明，请保留原笔。');
    }
    return transaction(async tx => {
      const v = await access(projectId, actor, tx);
      const isPrepare = event.action === 'prepareDemolitionMedia';
      const water = stage === waterproof.name;
      const nodeAction = water && ['waterNode','waterCorrect'].includes(operation);
      const evidence = operation === 'apply' || (!water && operation === 'submit') || nodeAction;
      const note = typeof event.note === 'string' ? event.note.trim() : '';
      const mediaIds = event.mediaIds ?? [];
      const checked = event.checked ?? [];
      let originalDecision = false;
      if (config?.demolitionTrial) {
        const plan = water && trial?.route === 'waterproofResume'
          ? waterproofDecisionPlan(trial, operation, expectedVersion) : demolitionPlan(trial, operation, expectedVersion);
        originalDecision = !isPrepare && plan?.originalRequestId === requestId;
        check(plan && plan.userId === userId && plan.version === expectedVersion && (plan.requestId === requestId || originalDecision),
          'NO_ACCESS', '提交编号或角色不属于本批验收。');
        if (plan.nodeIndex !== undefined) check(event.nodeIndex === plan.nodeIndex, 'NO_ACCESS', '仅可保存本窗指定的防水节点。');
        check(isPrepare ? plan.photos.some(p => p.clientKey === event.clientKey) &&
          event.declared?.mediaType === 'image' && event.declared?.contentType === 'image/jpeg' :
          Array.isArray(mediaIds) && mediaIds.length === plan.photos.length && plan.photos.every((p, i) => mediaIds[i] === p.uploadId),
        'BAD_INPUT', '须使用本批指定的现场照片。');
      }
      const params = [expectedVersion, operation, note, mediaIds, checked];
      const handover = finalStage && operation === 'submit' && !isPrepare ? completion.normalizeHandover(event.handover) : null;
      if (finalStage && operation === 'submit' && !isPrepare) {
        check(handover, 'BAD_INPUT', '请填写交付物品和数量、交付日期及参与人员。');
        params.push(handover);
      }
      const nodeBinding = nodeAction ? hash(JSON.stringify([event.nodeIndex, event.correctVersion, event.reason, event.outcome,
        ...(event.secondCoat === true ? [true] : [])])) : null;
      if (nodeAction) params.push(nodeBinding);
      const digest = hash(JSON.stringify(params));
      const prior = await get('stage_acceptance_history', eventId, tx);
      if (prior) {
        check(!isPrepare && prior.stage === stage && prior.digest === digest, 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD', '该编号已用于另一份内容。');
        if (single) check(prior.projectId === projectId && prior.userId === userId && prior.operation === 'apply' &&
          prior.version === 1 && prior.status === 'applied' && v.version === 1,
        'STAGE_STATE_CONFLICT', '本批原申请回执不完整。');
        return { projectId, requestId, version: prior.version, status: prior.status };
      }
      check(!originalDecision || event.resumeOriginalDecision === true, 'NO_ACCESS', '承接编号仅用于继续本机原笔防水决定。');
      check(!water || trial || expectedVersion !== 6 || !['accept', 'reject'].includes(operation) ||
        !/^water-[A-Za-z0-9_-]{1,64}-6-(accept|reject)$/.test(requestId),
      'ENTRY_DISABLED', '原笔防水决定需重新获准后续交。');
      const dedicatedRequest = stage === '油漆施工' ? /^paint-[A-Za-z0-9_-]{1,64}-(apply|submit|accept|reject)$/ :
        stage === '美缝' ? /^grout-[A-Za-z0-9_-]{1,64}-(apply|submit|accept|reject)$/ :
          stage === '安装与收口' ? /^install-[A-Za-z0-9_-]{1,64}-(apply|submit|accept|reject)$/ :
            stage === '保洁' ? /^clean-[A-Za-z0-9_-]{1,64}-(apply|submit|accept|reject)$/ : null;
      check(threePersonWindow || !dedicatedRequest?.test(requestId),
        'ENTRY_DISABLED', '本批验收已停写，原笔须在本批核对。');
      writable(v);
      if (tilingRecovery) check(tilingRecoveryDigests(trial), 'PHOTO_DIGEST_MISMATCH', '原图历史摘要未核实，请保留原笔。');
      check(v.version === expectedVersion && v.actions[operation], 'STAGE_STATE_CONFLICT', '验收进度或账号资格已变化。');
      if (operation === 'submit') {
        const problem = await recipientProblem(v.project, userId, tx);
        check(!problem, 'STAGE_RECIPIENT_UNAVAILABLE', problem);
      }
      let node;
      if (nodeAction) {
        try { node = waterproof.record(waterproof.fromActive(v.project.waterproofNodes), operation, event, now().getTime()); }
        catch (err) { check(false, 'BAD_INPUT', err.message); }
      }
      if (evidence) check(config?.enabled === true && config.platform?.rulesVerified === true &&
        config.platform?.tempUrlHostVerified === true && config.platform?.imageParamsVerified === true,
      'ENTRY_DISABLED', '验收影像入口尚未开放。');
      if (isPrepare) {
        const d = event.declared;
        if (pilot) check(d?.mediaType === 'image' && d.contentType === 'image/jpeg' && d.bytes <= 512 * 1024 &&
          /^[a-f0-9]{64}$/.test(event.photoSha256 || ''), 'BAD_INPUT', '请使用可核对的现场 JPEG 照片。');
        check(evidence && hasText(event.clientKey, 160) && validDeclaredMedia(d) && d.source === 'camera',
        'BAD_INPUT', '当前不能签发本阶段的现场影像。');
        const limited = config.demolitionTrial?.route === 'carpentryResume';
        if (limited) check(typeof event.photoSha256 === 'string' && /^[a-f0-9]{64}$/.test(event.photoSha256) && d.bytes <= 512 * 1024,
          'BAD_INPUT', '木工取证照片缺少摘要或超过本批大小上限。');
        const declared = { mediaType: d.mediaType, bytes: d.bytes, contentType: d.contentType,
          capturedAt: d.capturedAt, durationSeconds: d.durationSeconds || 0, source: 'camera' };
        if (single) {
          check(singleDemolitionSlot(event.photoSlot), 'BAD_INPUT', '本批只收取三个照片名额。');
          if (event.photoSlot > 0) await checkFirstSlot(projectId, actor, requestId, tx);
        }
        const uploadId = single ? singleDemolitionUploadId(projectId, event.photoSlot)
          : 'sm_' + hash(JSON.stringify([eventId, event.clientKey])).slice(0, 40);
        const cloudPath = buildCloudPath(projectId, eventId, uploadId, d.mediaType);
        const existing = await get('media_assets', uploadId, tx);
        if (tilingRecovery) {
          const index = v.trialPlan.photos.findIndex(slot => slot.clientKey === event.clientKey);
          const previous = index > 0 ? await get('media_assets', v.trialPlan.photos[index - 1].uploadId, tx) : null;
          check(index === 0 ? existing : previous?.status === 'confirmed' && previous.ownerUserId === userId &&
            previous.requestId === requestId && previous.photoSha256 === tilingRecoveryDigests(trial)[index - 1],
          'STAGE_STATE_CONFLICT', '原首图签发记录或上一张确认尚未核实。');
          if (existing) {
            check(existing.projectId === projectId && existing.ownerUserId === userId && existing.ownerOpenid === actor.user.openid &&
              existing.requestId === requestId && existing.cloudPath === cloudPath && !existing.recordId &&
              existing.mode === 'stageAcceptance' && existing.stage === stage && existing.stageVersion === 0 && existing.operation === 'apply' &&
              existing.declarationHash === hash(JSON.stringify(declared)) &&
              (existing.photoSha256 === undefined ? !existing.finalization && !existing.attemptId && existing.status === 'pending' :
                existing.photoSha256 === event.photoSha256),
            'MEDIA_DECLARATION_MISMATCH', '原照片与既定签发记录不符。');
            check(existing.status === 'pending' || existing.status === 'confirmed', 'STAGE_STATE_CONFLICT', '原照片状态无法核对。');
            check(tilingObjectState === 'present' || (!existing.finalization && !existing.attemptId && !existing.fileID && existing.status === 'pending'),
              'STAGE_STATE_CONFLICT', '原固化结果未核实，请保留原笔。');
            const end = Math.min(now().getTime() + 30 * 60000, trial.evidenceWindow.endsAtMs);
            await update('media_assets', uploadId, { photoSha256: event.photoSha256, tilingObjectState,
              expiresAt: new Date(end).toISOString() }, tx);
          } else {
            await add('media_assets', { _id: uploadId, projectId, ownerOpenid: actor.user.openid, ownerUserId: userId,
              stage, stageVersion: v.version, operation, requestId, mode: 'stageAcceptance', mediaType: d.mediaType, declared,
              photoSha256: event.photoSha256, tilingObjectState, declarationHash: hash(JSON.stringify(declared)),
              capturedAt: declared.capturedAt, source: 'camera', status: 'pending', cloudPath, recordId: null, fileID: null,
              finalization: null, createdAt: at(), expiresAt: new Date(Math.min(now().getTime() + 30 * 60000, trial.evidenceWindow.endsAtMs)).toISOString() }, tx);
          }
          return { projectId, requestId, uploadId, cloudPath, reused: !!existing,
            recoveryAction: tilingObjectState === 'present' ? 'confirm' : 'upload',
            ...(tilingObjectState === 'absent' && existing?.photoParts?.length ? {
              partCount: existing.photoParts.length,
              prefixSha256: hash(Buffer.concat(existing.photoParts.map(part => Buffer.from(part, 'base64'))))
            } : {}) };
        }
        check(event.recoverFirstPhoto !== true, 'STAGE_STATE_CONFLICT', '首图须按原笔恢复。');
        if (event.resumePhoto === true) {
          check(limited && existing && existing.projectId === projectId && existing.ownerUserId === userId &&
            existing.ownerOpenid === actor.user.openid && existing.requestId === requestId &&
            existing.cloudPath === cloudPath && !existing.recordId, 'STAGE_STATE_CONFLICT', '找不到相符的原照片申请。');
        }
        if (existing) {
          if (single) check(originalSlot(existing, projectId, actor, requestId) && existing.clientKey === event.clientKey,
            'STAGE_STATE_CONFLICT', '照片名额已由原申请占用，请继续原笔。');
          check((!(limited || pilot) || existing.photoSha256 === event.photoSha256) && existing.mode === 'stageAcceptance' && existing.stage === stage && existing.stageVersion === v.version && existing.operation === operation &&
            (!nodeAction || existing.nodeBinding === nodeBinding) && existing.declarationHash === hash(JSON.stringify(declared)), 'MEDIA_DECLARATION_MISMATCH', '原素材或验收进度已变化。');
          if (event.resumePhoto === true && existing.status === 'pending' && !existing.finalization &&
              !existing.fileID && !existing.attemptId && Date.parse(existing.expiresAt) <= now().getTime()) {
            const end = Math.min(now().getTime() + 30 * 60000, config.demolitionTrial.evidenceWindow.endsAtMs);
            await update('media_assets', uploadId, { expiresAt: new Date(end).toISOString() }, tx);
          }
        } else {
          await add('media_assets', { _id: uploadId, projectId, ownerOpenid: actor.user.openid, ownerUserId: userId,
            stage, stageVersion: v.version, operation, requestId, ...(nodeAction ? { nodeBinding } : {}), mode: 'stageAcceptance', mediaType: d.mediaType, declared,
            ...(limited || pilot ? { photoSha256: event.photoSha256 } : {}),
            ...(pilot ? { pilotStage: true, pilotDelivery: 'notReceived' } : {}),
            ...(single ? { stagePhotoSlot: event.photoSlot, clientKey: event.clientKey,
              scheduleId: single.scheduleId, scheduleVersion: single.scheduleVersion } : {}),
            declarationHash: hash(JSON.stringify(declared)), capturedAt: declared.capturedAt, source: 'camera',
            status: 'pending', cloudPath, recordId: null, fileID: null, finalization: null, createdAt: at(),
            expiresAt: new Date(threePersonWindow ? trial.evidenceWindow.endsAtMs : Math.min(now().getTime() + 30 * 60000,
              pilot ? pilotStageWindow(config).endsAtMs : Infinity)).toISOString() }, tx);
        }
        return { projectId, requestId, uploadId, cloudPath: existing?.tempCloudPath ?? cloudPath,
          ...(pilot ? { permitGeneration: existing ? permitGeneration(existing) : 0 } : {}),
          reused: !!existing, confirmed: existing?.status === 'confirmed',
          ...(event.resumePhoto === true && existing.photoParts?.length ? {
            partCount: existing.photoParts.length,
            prefixSha256: hash(Buffer.concat(existing.photoParts.map(part => Buffer.from(part, 'base64'))))
          } : {}) };
      }
      check((operation === 'accept' && !finalStage) || hasText(note, 1000), 'BAD_INPUT', '请填写说明、最终验收意见或退回原因。');
      check(Array.isArray(checked) && (operation !== 'submit' || checked.length === checks.length &&
        checks.every((_, i) => checked.includes(String(i)))), 'BAD_INPUT', '请完成全部' + stage + '检查项。');
      check(Array.isArray(mediaIds) && (evidence ? mediaIds.length >= 3 : !mediaIds.length) &&
        new Set(mediaIds).size === mediaIds.length, 'BAD_INPUT', '请分别提交本次现场拍摄的影像。');
      if (single) {
        check(mediaIds.length === 3 && mediaIds.every((id, index) => id === singleDemolitionUploadId(projectId, index)),
          'BAD_INPUT', '请按顺序提交原申请的三个照片名额。');
        const priorHistory = (await tx.collection('stage_acceptance_history').where({ projectId, stage }).limit(1).get()).data;
        check(priorHistory?.length === 0, 'STAGE_STATE_CONFLICT', '本批仅支持首次拆改验收申请。');
      }
      const media = [];
      const releasePhotos = new Map();
      for (const id of mediaIds) {
        check(hasText(id, 160), 'BAD_INPUT', '验收影像编号无效。');
        const a = await get('media_assets', id, tx);
        if (single) check(originalSlot(a, projectId, actor, requestId),
          'MEDIA_NOT_CONFIRMED', '照片不属于本批原申请。');
        check(a && a.projectId === projectId && a.ownerUserId === userId && a.ownerOpenid === actor.user.openid &&
          a.mode === 'stageAcceptance' && a.stage === stage && a.stageVersion === v.version && a.operation === operation &&
          a.requestId === requestId && (!nodeAction || a.nodeBinding === nodeBinding) && a.source === 'camera' && !a.recordId && a.status === 'confirmed' &&
          a.finalization?.state === 'confirmed' && a.frozen?.detection?.verdict === 'pass' &&
          hasText(a.finalFileID, 300), 'MEDIA_NOT_CONFIRMED', '影像尚未确认或不属于本次验收。');
        if (config?.release?.enabled && a.mediaType === 'image') {
          const digest = a.frozen.sha256;
          check(typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) && ![...releasePhotos.values()].includes(digest),
            'BAD_INPUT', '请分别拍摄不同的现场照片。');
          const bound = (await tx.collection('media_assets').where({ projectId, stage,
            boundStagePhotoSha256: digest }).limit(1).get()).data;
          check(bound?.length === 0, 'BAD_INPUT', '本阶段已有相同的验收照片，请重新现场拍摄。');
          releasePhotos.set(id, digest);
        }
        if (threePersonWindow || pilot) {
          check(typeof a.frozen.sha256 === 'string' && /^[a-f0-9]{64}$/.test(a.frozen.sha256) && !v.trialDigests.has(a.frozen.sha256),
            'BAD_INPUT', '本批验收须分别拍摄不同的现场照片。');
          v.trialDigests.add(a.frozen.sha256);
        }
        if (pilot) {
          const matching = (await tx.collection('media_assets').where({ projectId, photoSha256: a.frozen.sha256,
            pilotStageBound: true }).limit(1).get()).data;
          check(a.pilotStage === true && a.pilotPhotoReceived === true && matching?.length === 0,
            'MEDIA_NOT_CONFIRMED', '本次只能绑定独立收件的现场照片。');
        }
        if (tilingRecovery) {
          const digest = tilingRecoveryDigests(trial)[media.length];
          check(digest && a.photoSha256 === digest && a.frozen.sha256 === digest &&
            ['absent', 'present'].includes(a.tilingObjectState),
          'MEDIA_NOT_CONFIRMED', '原照片摘要未核实。');
        }
        media.push({ id, type: a.mediaType, capturedAt: a.capturedAt });
      }
      const photos = media.filter(m => m.type === 'image').length;
      check(!evidence || (photos >= 3 && photos <= 9), 'BAD_INPUT', '每次须独立现场拍摄 3～9 张照片。');
      let evidenceVersion;
      if (water && operation === 'submit') {
        const end = v.project.waterproofNodes[3];
        const source = await get('stage_acceptance_history', end.eventId, tx);
        check(source?.projectId === projectId && source.stage === stage && source.version === end.version &&
          source.node?.secondCoat === true && source.node.nodeIndex === 3 && source.role === '管家' &&
          source.media?.filter(m => m.type === 'image').length >= 3,
        'STAGE_STATE_CONFLICT', '无法核实第四节点的第二遍防水记录。');
        evidenceVersion = source.version;
        for (const item of source.media) {
          const original = await get('media_assets', item.id, tx);
          check(waterproofAssetMatches(original, source, item), 'MEDIA_NOT_CONFIRMED', '第四节点的现场影像绑定不完整。');
        }
        media.push(...source.media);
      }
      if (water && operation === 'accept') {
        const submission = waterSubmissionId && await get('stage_acceptance_history', waterSubmissionId, tx);
        check(waterEvidence && submission?.version === v.version &&
          await verifyWaterproofEvidence(v.project, submission, tx, waterEvidence),
        'WATERPROOF_EVIDENCE_UNVERIFIED', '无法核实本次防水送审依据，请退回管家核对。');
      }
      if (gateRequired) {
        const scanned = Array.isArray(openIssues);
        // 已完成问题扫描后的代次冲突，单独标记为本次明确拒写。
        const conflictCode = operation === 'accept' && scanned && (finalStage || pilot)
          ? (pilot ? 'PILOT_STAGE_ISSUE_EPOCH_CHANGED' : 'COMPLETION_ISSUE_EPOCH_CHANGED') : 'STAGE_STATE_CONFLICT';
        check(scanned && scannedEpoch === v.project.issueEpoch, conflictCode, '核对期间项目问题已变化，请重新查看。');
        check(!openIssues.length, 'STAGE_ISSUES_OPEN', finalStage ? '请先处理结束项目内全部问题。' : '请先处理' + stage + '问题并核对旧问题的阶段。');
      }
      if (finalStage && gateRequired) {
        check(Array.isArray(phases) && !phases.length, 'COMPLETION_STAGES_OPEN',
          '缺少主业主通过记录：' + (phases || STAGES).join('、'));
        check(await verifyWaterproofApproval(v.project, waterproofProof, tx),
          'COMPLETION_STAGES_OPEN', '无法核实防水与闭水试验通过时的影像凭据。');
        const materials = completion.materialState(v.project.completionMaterials, projectId);
        check(materials.state !== 'unavailable', 'COMPLETION_MATERIALS_UNAVAILABLE', '材料批次来源不可用，无法核实应确认批次。');
        check(materials.state !== 'blocked', 'COMPLETION_MATERIALS_OPEN', '请先处理并确认全部应确认材料批次。');
      }
      const version = v.version + 1, status = nodeAction ? 'applied' : next[operation];
      const role = operation === 'apply' ? '师傅' : ['accept', 'reject'].includes(operation) ? '主业主' : '管家';
      const result = { projectId, requestId, version, status };
      if (threePersonWindow || pilot) writable(v);
      if (evidence) {
        for (const { id } of media) await update('media_assets', id, { recordId: eventId, boundAt: at(),
          ...(releasePhotos.has(id) ? { boundStagePhotoSha256: releasePhotos.get(id) } : {}),
          ...(pilot ? { pilotStageBound: true } : {}),
          ...(tilingRecovery || config?.demolitionTrial?.route === 'carpentryResume' ? { photoParts: [] } : {}) }, tx);
      }
      await add('stage_acceptance_history', { _id: eventId, projectId, userId, requestId, role, stage, status, operation, version,
        note, media, ...(handover ? { handover } : {}), ...(node ? {node} : {}), ...(evidenceVersion ? {evidenceVersion} : {}),
        checks: operation === 'submit' ? checks : [], digest, createdAt: at() }, tx);
      const closeStage = (threePersonWindow && version === 3) || tilingRecovery || config?.demolitionTrial?.ownerReviewWindow != null ||
        (isEvidenceResume(config?.demolitionTrial) && operation === 'submit') ||
        (config?.demolitionTrial?.route === 'waterproofResume' && (node?.outcome === 'failed' ||
          version === config.demolitionTrial.evidenceWindow.startVersion + config.demolitionTrial.evidenceWindow.steps.length));
      const completeProject = finalStage && operation === 'accept';
      await update('projects', projectId, { [prefix + 'Version']: version, [prefix + 'Status']: status,
        ...(completeProject ? { status: 'completed', completedAt: at(), version: (v.project.version || 0) + 1,
          ...(v.project.scope==='production' && config?.release ? {aftercareWriteMode:'ready'} : {}),
          scheduleWriteMode: 'maintenance', issueWriteMode: 'maintenance', siteRecordWriteMode: 'maintenance' } : {}),
        ...(water && operation === 'apply' ? { waterproofNodes: [] } : {}),
        ...(node ? { waterproofNodes: waterproof.advance(v.project.waterproofNodes, { nodeIndex:node.nodeIndex,
          occurredMs:node.occurredMs, ...(node.refill ? { refill:true } : {}), ...(node.outcome ? { outcome:node.outcome } : {}),
          ...(node.secondCoat ? { secondCoat:true } : {}), version, eventId }) } : {}),
        ...(closeStage || completeProject ? { stageAcceptanceWriteMode: 'maintenance' } : {}),
        ...(operation === 'submit' ? { [prefix + 'Submitter']: userId } : {}), issueEpoch: (pilot ? v.project.issueEpoch ?? 0 : v.project.issueEpoch) + 1 }, tx);
      const reviewWindow = config?.demolitionTrial?.ownerReviewWindow;
      await audit(tx, actor.user, role, 'stageAcceptance.' + operation, projectId, null,
        reviewWindow != null ? { version: v.version, stageAcceptanceWriteMode: 'ready', issueEpoch: v.project.issueEpoch,
          scheduleEpoch: v.project.scheduleEpoch, batchId: config.demolitionTrial.batchId } : { stage, version: v.version },
        reviewWindow != null ? { ...result, stageAcceptanceWriteMode: 'maintenance' } :
          { ...result, stage, ...(closeStage ? { stageAcceptanceWriteMode: 'maintenance' } : {}),
            ...(completeProject ? { projectStatus: 'completed' } : {}) });
      return result;
    });
  };
}
module.exports = { createStageService, stageEntry, ownerReviewOpen, ownerReviewTasks };
