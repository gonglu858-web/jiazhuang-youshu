const name = '竣工验收与交付';
const checks = [
  '前面 10 个施工阶段都已经由主业主确认通过。',
  '项目内全部问题均已处理结束，不允许保留未解决问题完成交付。',
  '按施工图、效果图、合同和变更记录进行全屋检查，没有明显漏做、错做或未完成项目。',
  '给水、排水、开关、插座、灯具、门窗、洁具、柜体及相关设备完成最终功能检查。',
  '项目内应确认的材料批次均已由主业主确认，不存在“待补拍”或“待确认”材料。',
  '水电管线图、设计变更、隐蔽工程影像、打压记录、闭水记录和各阶段验收记录齐全。',
  '材料及设备的说明书、合格证明、保修凭证、型号信息和售后联系方式已经整理。',
  '钥匙、门禁卡、遥控器、备用五金及其他交付物品按清单移交，并记录数量。',
  '按房间拍摄竣工全景和重点设施，记录交付日期、参与人员及最终验收意见。'
];

const clean = value => typeof value === 'string' ? value.trim() : '';
function validateHandover(value) {
  const items = clean(value?.items), date = clean(value?.date), people = clean(value?.people);
  const errors = {};
  if (!items) errors.items = '请填写交付物品及数量，每行一项。';
  else if (items.length > 1000) errors.items = '交付物品及数量最多 1000 字。';
  else {
    const invalid = items.split(/\r?\n/).findIndex(line => !/^\s*[^:：\s][^:：]*[:：]\s*[1-9]\d{0,8}\s*$/.test(line));
    if (invalid !== -1) {
      const leading = value.items.length - value.items.trimStart().length;
      const firstLine = value.items.slice(0, leading).split('\n').length;
      errors.items = `第 ${firstLine + invalid} 行格式有误。每行填写「物品：数量」，数量为 1～9 位正整数。`;
    }
  }
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(date) : NaN;
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) {
    errors.date = '请选择或填写有效的交付日期，格式为年-月-日，例如 2026-12-05。';
  }
  if (!people || people.length > 300) errors.people = '请填写参与人员，最多 300 字。';
  return { errors, handover: Object.keys(errors).length ? null : { items, date, people } };
}

function normalizeHandover(value) {
  return validateHandover(value).handover;
}

const batchStates = {
  needsEvidence: '待补拍', pending: '待确认', issue: '有问题待处理', confirmed: '已确认'
};
function materialEvidenceReady(evidence) {
  const photos = evidence?.photoIds, videos = evidence?.videoIds;
  if (!Array.isArray(photos) || photos.length < 3 || !Array.isArray(videos) || !videos.length) return false;
  const ids = [...photos, ...videos];
  return ids.every(id => clean(id)) && new Set(ids).size === ids.length;
}

// 仅接受项目范围明确且覆盖完整的服务端批次快照。无快照、部分覆盖和坏数据均不能证明零批次。
function materialState(snapshot, projectId) {
  const unavailable = { state: 'unavailable', batches: [] };
  if (snapshot?.schemaVersion !== 1 || snapshot.projectId !== projectId || snapshot.coverage !== 'complete' ||
      !Array.isArray(snapshot.batches)) return unavailable;
  const ids = new Set(), batches = [];
  for (const batch of snapshot.batches) {
    if (batch?.projectId !== projectId || !clean(batch.id) || batch.id.length > 160 || ids.has(batch.id) ||
        !clean(batch.name) || batch.name.length > 160 || !Object.hasOwn(batchStates, batch.status)) return unavailable;
    if (batch.status === 'confirmed' && (!clean(batch.confirmation?.userId) || batch.confirmation.role !== '主业主' ||
        !clean(batch.confirmation.at) || !Number.isFinite(Date.parse(batch.confirmation.at)))) return unavailable;
    ids.add(batch.id);
    const status = batch.status === 'confirmed' && !materialEvidenceReady(batch.evidence) ? 'needsEvidence' : batch.status;
    batches.push({ id: batch.id, name: batch.name, status, label: batchStates[status],
      ...(status === 'confirmed' ? { confirmedAt: batch.confirmation.at } : {}) });
  }
  return { state: batches.some(batch => batch.status !== 'confirmed') ? 'blocked' : batches.length ? 'confirmed' : 'zero', batches };
}

function hasStageApproval(version, status, submission, approval) {
  const validActor = row => clean(row?.userId) && row.userId.length <= 160;
  return status === 'passed' && Number.isSafeInteger(version) && version >= 3 &&
    submission?.version === version - 1 && (submission.operation ?? submission.action) === 'submit' &&
    submission.role === '管家' && validActor(submission) &&
    approval?.version === version && (approval.operation ?? approval.action) === 'accept' &&
    approval.role === '主业主' && validActor(approval) && submission.userId !== approval.userId;
}

function hasWaterproofEvidence(submission, nodes) {
  const waterproof = require('./waterproof');
  const hour = 3600000;
  if (!submission || !Array.isArray(nodes)) return false;
  const legacy = nodes.length === 5 && nodes[3]?.secondCoat !== true;
  const required = legacy ? waterproof.legacyChecks : waterproof.checks;
  return (legacy || nodes.length === 4 && nodes[3]?.secondCoat === true) && submission.role === '管家' &&
    (submission.operation ?? submission.action) === 'submit' &&
    Array.isArray(submission.checks) && submission.checks.length === required.length &&
    required.every((text, i) => submission.checks[i] === text) &&
    nodes.every((node, index) => node?.nodeIndex === index && node.role === '管家' &&
      Number.isSafeInteger(node.occurredMs) && (index === 0 || node.occurredMs >= nodes[index - 1].occurredMs) &&
      Number.isSafeInteger(node.version) && node.version > 1 && node.version < submission.version) &&
    new Set(nodes.map(node => node.version)).size === nodes.length && submission.evidenceVersion === nodes.at(-1).version &&
    nodes[1].outcome === 'passed' && nodes[1].occurredMs - nodes[0].occurredMs >= 72 * hour &&
    (!legacy || nodes[4].outcome === 'passed' && nodes[4].occurredMs - nodes[3].occurredMs >= 48 * hour);
}

module.exports = { name, checks, validateHandover, normalizeHandover, materialState, hasStageApproval, hasWaterproofEvidence };
