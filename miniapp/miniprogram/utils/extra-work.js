const statuses = {
  pending: '待主业主确认报价', approved: '已确认待安排', rejected: '报价已拒绝', assigned: '已安排待开工',
  working: '施工中', applied: '待管家验收', review: '待主业主验收', followup: '待管家安排返工',
  returned: '返工中', completed: '已完成', cancelPending: '待主业主确认取消', cancelled: '已取消',
  settling: '待主业主确认结算', terminated: '已终止施工'
};
const operations = {
  add: ['管家', null, 'pending', '登记增项'], revise: ['管家', ['pending', 'approved', 'rejected', 'assigned'], 'pending', '改版重新报价'],
  approve: ['主业主', ['pending'], 'approved', '确认本版价格与工期'], reject: ['主业主', ['pending'], 'rejected', '拒绝报价'],
  assign: ['管家', ['approved', 'assigned'], 'assigned', '安排施工'],
  reassign: ['管家', ['working', 'returned'], null, '改派责任师傅'],
  start: ['师傅', ['assigned'], 'working', '开始施工'], apply: ['师傅', ['assigned', 'working', 'returned'], 'applied', '申请验收'],
  return: ['管家', ['applied'], 'returned', '管家退回'], submit: ['管家', ['applied'], 'review', '现场检查并送审'],
  accept: ['主业主', ['review'], 'completed', '确认增项完成'], rejectWork: ['主业主', ['review'], 'followup', '退回验收'],
  arrangeAgain: ['管家', ['followup'], 'returned', '安排返工'],
  withdraw: ['管家', ['pending', 'rejected'], 'cancelled', '撤回或取消'],
  requestCancel: ['管家', ['approved', 'assigned'], 'cancelPending', '申请取消'],
  acceptCancel: ['主业主', ['cancelPending'], 'cancelled', '确认取消'],
  rejectCancel: ['主业主', ['cancelPending'], null, '拒绝取消'],
  settle: ['管家', ['working', 'applied', 'review', 'followup', 'returned'], 'settling', '登记终止结算'],
  acceptSettlement: ['主业主', ['settling'], 'terminated', '确认终止结算'],
  rejectSettlement: ['主业主', ['settling'], null, '拒绝终止结算']
};
const stages = ['拆改', '砌墙', '水电隐蔽工程', '防水与闭水试验', '泥瓦铺贴', '木工施工', '油漆施工', '美缝', '安装与收口', '保洁', '竣工验收与交付'];
const trades = ['拆改', '泥瓦', '水电', '防水', '木工', '油漆', '美缝', '安装', '保洁'];
const proposalOps = ['add', 'revise'];
const cameraOps = ['apply', 'submit'];
const noteOps = ['reassign', 'reject', 'apply', 'return', 'submit', 'rejectWork', 'arrangeAgain', 'withdraw', 'requestCancel', 'rejectCancel', 'settle', 'rejectSettlement'];
const dispatchOps = ['assign', 'reassign'];
const terminal = ['cancelled', 'terminated', 'completed'];
const labels = Object.fromEntries(Object.entries(operations).map(([key, spec]) => [key, spec[3]]));
const requirement = '现场拍摄至少 3 张照片，视频可补充。';
const documentLimit = 8 * 1024 * 1024;
const partBytes = 192 * 1024;
const allowedExtensions = ['pdf', 'dwg', 'txt', 'doc', 'docx', 'xls', 'xlsx'];
const fail = message => { throw new Error(message); };
function required(value, label, max = 1000) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) fail('请填写有效的' + label + '。');
  return value.trim();
}
function money(value, label) {
  const raw = String(value ?? '').trim();
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(raw)) fail('请填写有效的' + label + '，最多两位小数。');
  const [units, decimals = ''] = raw.split('.');
  return Number(units) * 100 + Number(decimals.padEnd(2, '0'));
}
const amount = cents => (cents / 100).toFixed(2);
function date(value) {
  const ms = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(ms) ||
      new Date(ms).toISOString().slice(0, 10) !== value) fail('请选择有效的施工日期。');
  return value;
}
function payload(input) {
  const { operation } = input;
  if (!Object.hasOwn(operations, operation)) fail('增项操作无效。');
  const note = noteOps.includes(operation) ? required(input.note, '原因或说明') : '';
  const result = { operation, note };
  if (proposalOps.includes(operation)) {
    const { form = {} } = input;
    if (!stages.includes(form.stage)) fail('请选择所属阶段。');
    if (!trades.includes(form.trade)) fail('请选择本笔实际施工工种。');
    if (!/^\d{1,4}$/.test(String(form.delayDays ?? '').trim())) fail('请填写非负的工期影响天数。');
    const material = money(form.material, '材料费'), labor = money(form.labor, '人工费');
    result.proposal = {
      name: required(form.name, '增项名称', 120), location: required(form.location, '施工位置', 240), stage: form.stage, trade: form.trade,
      reason: required(form.reason, '增加原因'), content: required(form.content, '施工内容'),
      delayDays: Number(form.delayDays), price: { material, labor, total: material + labor }
    };
  }
  if (operation === 'assign') {
    const start = date(input.start), end = date(input.end);
    if (end < start) fail('结束日期不能早于开始日期。');
    result.assignment = { workerId: required(input.workerId, '责任师傅', 160), start, end };
  }
  if (operation === 'reassign') result.assignment = { workerId: required(input.workerId, '接手师傅', 160) };
  if (operation === 'settle') {
    result.settlement = { quantity: required(input.quantity, '已完成工程量'), actual: money(input.actual, '实际费用') };
  }
  return result;
}
function roles(member, project, actor) {
  return (member?.status === 'active' && Array.isArray(member.roles) ? member.roles : [])
    .filter(role => role !== '主业主' || project.primaryOwnerUserId === actor);
}
const managed = roles => roles.some(role => ['负责人', '管家', '主业主', '家庭成员', '设计师'].includes(role));
const hasPriceGrant = (member, role) => Number.isSafeInteger(member?.extraPriceAccess?.[role]) &&
  member.extraPriceAccess[role] === (member.version || 0);
const priceVisible = (roles, member) => roles.some(role => ['负责人', '管家', '主业主'].includes(role)) ||
  roles.some(role => ['家庭成员', '设计师'].includes(role) && hasPriceGrant(member, role));
const assignedTo = (row, userId) => row?.assignment?.workerId === userId && row.confirmedProposal === row.proposalVersion;
const eligibleWorker = (row, member) => trades.includes(row?.proposal?.trade) && member?.status === 'active' &&
  Array.isArray(member.roles) && member.roles.includes('师傅') && Array.isArray(member.trades) &&
  member.trades.includes(row.proposal.trade);
const replacementRequired = row => ['working', 'returned'].includes(row?.status);
const candidate = (row, member) => eligibleWorker(row, member) &&
  (!replacementRequired(row) || row.assignment?.workerId !== member.userId);
function actions(row, roles, userId, writable) {
  if (!writable) return [];
  return Object.entries(operations).filter(([op, [role, from]]) => roles.includes(role) &&
    (row ? from?.includes(row.status) : op === 'add') &&
    (role !== '师傅' || assignedTo(row, userId)) &&
    (!dispatchOps.includes(op) || row.confirmedProposal === row.proposalVersion && trades.includes(row.proposal?.trade) &&
      (op !== 'reassign' || !!row.assignment?.workerId)) &&
    (op !== 'accept' && op !== 'rejectWork' || row.submitter !== userId)).map(([op]) => op);
}
function checkEvidence(operation, evidence) {
  if (proposalOps.includes(operation)) {
    if (!evidence.length || evidence.length > 9 || evidence.some(item => !['file', 'image'].includes(item.kind))) {
      fail('请提供至少一项报价单、现场照片、图纸或说明文件。');
    }
  } else if (cameraOps.includes(operation)) {
    const photos = evidence.filter(item => item.kind === 'image').length;
    if (photos < 3 || photos > 9 || evidence.length > 10 || evidence.some(item => !['image', 'video'].includes(item.kind))) {
      fail('至少现场拍摄 3 张照片，视频可补充。');
    }
  } else if (evidence.length) fail('此操作不接收附件。');
}
function advance(old, input, evidence, actor, at) {
  const { operation, note } = input;
  checkEvidence(operation, evidence);
  const version = (old?.version || 0) + 1;
  const proposalVersion = (old?.proposalVersion || 0) + (input.proposal ? 1 : 0);
  const state = operation === 'reassign' ? old.status : operations[operation][2] || old.returnStatus;
  const next = { ...old, version, proposalVersion, status: state };
  if (input.proposal) Object.assign(next, { proposal: input.proposal, confirmedProposal: null, assignment: null });
  if (operation === 'approve') next.confirmedProposal = proposalVersion;
  if (input.assignment) next.assignment = operation === 'reassign' ? { ...old.assignment, workerId: input.assignment.workerId } : input.assignment;
  if (operation === 'submit') next.submitter = actor.id;
  if (['requestCancel', 'settle'].includes(operation)) next.returnStatus = old.status;
  const entry = { version, proposalVersion, operation, status: state, role: operations[operation][0],
    by: actor.name, actorId: actor.id, at, note, evidence };
  if (input.proposal) entry.proposal = input.proposal;
  if (input.assignment) entry.assignment = next.assignment;
  if (operation === 'reassign') entry.previousWorkerId = old.assignment.workerId;
  if (input.settlement) entry.settlement = input.settlement;
  next.history = [...(old?.history || []), entry];
  return next;
}
function publicProposal(proposal, priced) {
  const { name, location, stage, trade, content, delayDays } = proposal;
  return { name, location, stage, ...(trade ? { trade } : {}), content, delayDays, ...(priced ? { reason: proposal.reason, price: proposal.price } : {}) };
}
function workerDetails(row, roles, userId) {
  if (!roles.includes('师傅') || !assignedTo(row, userId)) return null;
  const { name, location, content } = row.proposal, { start, end } = row.assignment;
  return { id: row.id, extraWork: true, name, location, content, start, end, requirement };
}
function task(row, roles, userId, selectedDate) {
  const details = workerDetails(row, roles, userId);
  return details && !terminal.includes(row.status) && (!selectedDate || selectedDate >= details.start && selectedDate <= details.end)
    ? details : null;
}
function projection(row, roles, userId, priced, writable, workerOnly = false) {
  const available = actions(row, roles, userId, writable);
  if (workerOnly) return { ...workerDetails(row, roles, userId), expectedVersion: row.version,
    actions: available.filter(op => operations[op][0] === '师傅'),
    instructions: row.history.filter(entry => ['return', 'arrangeAgain'].includes(entry.operation)).at(-1)?.note || '' };
  const history = row.history.map(({ version, proposalVersion, operation, role, by, at, evidence, note, proposal, assignment, settlement, previousWorkerId }) => ({
    version, proposalVersion, operation, role, by, at,
    ...(proposal ? { proposal: publicProposal(proposal, priced) } : {}),
    ...(priced && assignment ? { assignment } : {}),
    ...(priced && previousWorkerId ? { previousWorkerId } : {}),
    ...(priced && settlement ? { settlement } : {}),
    ...(priced ? { note } : {}),
    evidence: (proposalOps.includes(operation) && !priced ? [] : evidence).map(({ id, kind, name }) => ({ id, kind, name }))
  }));
  return { id: row.id, version: row.version, proposalVersion: row.proposalVersion, status: row.status,
    proposal: publicProposal(row.proposal, priced), assignment: priced ? row.assignment : null, actions: available, history };
}
module.exports = { statuses, operations, stages, trades, labels, proposalOps, cameraOps, noteOps, dispatchOps, terminal, requirement, documentLimit, partBytes,
  allowedExtensions, amount, payload, checkEvidence, roles, managed, hasPriceGrant, priceVisible, actions, advance,
  workerDetails, task, projection, assignedTo, candidate };
