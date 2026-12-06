const completion = require('./completion');
const waterproof = require('./waterproof');
const { time } = require('./date');

// 仅用于本机原生示例。旧示例按缺失字段补齐，已有施工安排和现场记录保持原样。
function addStageDemo(state, stages) {
  if (state.stageAcceptances !== undefined) {
    addOrdinaryStages(state);
    addCompletionDemo(state, stages);
    return state;
  }
  state.stageAcceptances = [];
  const project = state.projects.find(row => row.id === 'demo-a');
  if (!project) return state;
  project.primaryOwnerId = project.primaryOwnerId || 'owner';
  if (!state.accounts.some(row => row.id === 'demolition')) {
    state.accounts.push({ id: 'demolition', name: '示例拆改师傅', label: '示例拆改师傅 · 申请阶段验收' });
  }
  if (!state.members.some(row => row.projectId === project.id && row.userId === 'demolition')) {
    state.members.push({ projectId: project.id, userId: 'demolition', roles: ['师傅'], trades: ['拆改'], status: 'active' });
  }
  state.stageAcceptances.push({ projectId: project.id, stage: '拆改', status: 'working', version: 0, history: [] });
  state.issues = (state.issues || []).concat([
    { id: 'demo-demolition-opening', projectId: project.id, stage: '拆改', title: '厨房门洞尺寸复核',
      status: 'awaiting_owner', version: 2, history: [
        { version: 1, by: '示例主业主', note: '请核对厨房门洞净宽。' },
        { version: 2, by: '示例管家', note: '已按完成面复测，门洞净宽与交底图一致。', basis: '拆改交底图 A-02、厨房门洞尺寸复测记录。' }
      ] },
    { id: 'demo-masonry-wall', projectId: project.id, stage: '砌墙', title: '次卧隔墙定位待检查',
      status: 'checking', version: 1, history: [{ version: 1, by: '示例主业主', note: '请核对隔墙定位。' }] }
  ]);
  addOrdinaryStages(state);
  addCompletionDemo(state, stages);
  return state;
}

function addCompletionDemo(state, stages) {
  const id = 'demo-completion', name = '示例丙 · 竣工交付', address = '虚构地址 · 示例楼栋 C';
  const existing = state.projects.find(project => project.id === id);
  if (existing && (existing.name !== name || existing.address !== address || existing.stage !== completion.name)) return;
  if (!existing) {
    state.projects.push({ id, name, address, stage: completion.name, status: '施工中', primaryOwnerId: 'owner',
      completionMaterials: { schemaVersion: 1, projectId: id, coverage: 'complete', batches: [] } });
    for (const [userId, role] of [['manager', '管家'], ['owner', '主业主'], ['family', '家庭成员']]) {
      state.members.push({ projectId: id, userId, roles: [role], trades: [], status: 'active' });
    }
    for (const stage of stages) {
      state.stageAcceptances.push({ projectId: id, stage, status: 'working', version: 0, history: [] });
    }
  }
  const accept = { version: 1, action: 'accept', label: '主业主验收通过',
    userId: 'owner', role: '主业主', by: '示例主业主', at: state.seedDate + ' 09:00:00', note: '虚构示例的历史通过记录。' };
  for (const stage of stages.filter(name => name !== completion.name)) {
    const row = state.stageAcceptances.find(record => record.projectId === id && record.stage === stage);
    const previous = row?.history?.[0];
    const untouched = row?.status === 'passed' && row.version === 1 && Array.isArray(row.history) && row.history.length === 1 &&
      Object.keys(previous || {}).length === Object.keys(accept).length && Object.keys(accept).every(key => previous[key] === accept[key]);
    if (row && (!existing || untouched)) {
      row.history = completionDemoHistory(stage, accept);
      row.version = row.history.length;
      row.status = 'passed';
    }
  }
}

function completionDemoHistory(stage, approval) {
  // 已验收的合成项目只预置历史。闭水节点沿用实际记录规则生成。
  const { definitions } = require('./stage-acceptance');
  const hour = 3600000;
  const end = Date.parse(approval.at.replace(' ', 'T') + '+08:00');
  const start = end - 6 * 24 * hour;
  const keeper = { userId: 'manager', role: '管家', by: '示例管家' };
  const history = [{ version: 1, action: 'apply', label: '师傅申请验收', userId: 'demo-completion-worker',
    role: '师傅', by: '示例竣工项目师傅', at: time(new Date(start - hour)), note: '虚构示例施工完成申请。' }];
  let evidenceVersion;
  if (stage === waterproof.name) {
    for (const [nodeIndex, elapsed] of [0, 72, 73, 74].entries()) {
      const at = start + elapsed * hour;
      const node = waterproof.record(waterproof.progress(history), 'waterNode',
        { nodeIndex, ...(nodeIndex === 1 ? { outcome: 'passed' } : {}), ...(nodeIndex === 3 ? { secondCoat: true } : {}) }, at);
      history.push({ ...keeper, ...node, action: 'waterNode', version: history.length + 1, at: time(new Date(at)),
        note: '虚构示例闭水节点记录。' });
    }
    evidenceVersion = history.length;
  }
  history.push({ ...keeper, version: history.length + 1, action: 'submit', label: '管家提交验收',
    checks: definitions.get(stage).checks.slice(), at: time(new Date(end - hour)), note: '虚构示例管家独立检查并送审。',
    ...(evidenceVersion ? { evidenceVersion } : {}) });
  history.push({ ...approval, version: history.length + 1 });
  return history;
}

function addOrdinaryStages(state) {
  const existing = state.stageAcceptances.filter(row => row.projectId === 'demo-a');
  if (!existing.some(row => row.stage === '拆改')) return;
  if (!existing.some(row => row.stage === '防水与闭水试验')) {
    if (!state.accounts.some(row => row.id === 'waterproof')) {
      state.accounts.push({ id: 'waterproof', name: '示例防水师傅', label: '示例防水师傅 · 申请防水验收' });
    }
    if (!state.members.some(row => row.projectId === 'demo-a' && row.userId === 'waterproof')) {
      state.members.push({ projectId: 'demo-a', userId: 'waterproof', roles: ['师傅'], trades: ['防水'], status: 'active' });
    }
  }
  if (!state.accounts.some(row => row.id === 'painter')) {
    state.accounts.push({ id: 'painter', name: '示例油漆师傅', label: '示例油漆师傅 · 申请阶段验收' });
  }
  if (!state.members.some(row => row.projectId === 'demo-a' && row.userId === 'painter')) {
    state.members.push({ projectId: 'demo-a', userId: 'painter', roles: ['师傅'], trades: ['油漆'], status: 'active' });
  }
  if (!state.accounts.some(row => row.id === 'groutWorker')) {
    state.accounts.push({ id: 'groutWorker', name: '示例美缝师傅', label: '示例美缝师傅 · 申请阶段验收' });
  }
  if (!state.members.some(row => row.projectId === 'demo-a' && row.userId === 'groutWorker')) {
    state.members.push({ projectId: 'demo-a', userId: 'groutWorker', roles: ['师傅'], trades: ['美缝'], status: 'active' });
  }
  if (!state.accounts.some(row => row.id === 'installer')) {
    state.accounts.push({ id: 'installer', name: '示例安装师傅', label: '示例安装师傅 · 申请阶段验收' });
  }
  if (!state.members.some(row => row.projectId === 'demo-a' && row.userId === 'installer')) {
    state.members.push({ projectId: 'demo-a', userId: 'installer', roles: ['师傅'], trades: ['安装'], status: 'active' });
  }
  if (!state.accounts.some(row => row.id === 'cleaner')) {
    state.accounts.push({ id: 'cleaner', name: '示例保洁师傅', label: '示例保洁师傅 · 申请阶段验收' });
  }
  if (!state.members.some(row => row.projectId === 'demo-a' && row.userId === 'cleaner')) {
    state.members.push({ projectId: 'demo-a', userId: 'cleaner', roles: ['师傅'], trades: ['保洁'], status: 'active' });
  }
  for (const stage of ['砌墙', '水电隐蔽工程', '防水与闭水试验', '泥瓦铺贴', '木工施工', '油漆施工', '美缝', '安装与收口', '保洁']) {
    if (!existing.some(row => row.stage === stage)) {
      state.stageAcceptances.push({ projectId: 'demo-a', stage, status: 'working', version: 0, history: [] });
    }
  }
}

module.exports = { addStageDemo };
