// Both independently packaged runtimes display the same Beijing wall time.
const time = date => new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
const name = '防水与闭水试验';
const nodes = ['第一遍防水完成及第一次闭水开始', '第一次闭水结束', '卫生间回填完成', '第二遍防水完成'];
const checks = [
  '防水施工范围、高度和部位与施工图或现场交底一致。',
  '防水材料的品牌、型号和有效期与项目约定一致。',
  '防水施工前的基层坚固、平整、干净，没有明显空鼓、裂缝和积水。',
  '地漏、管根、墙角、门槛和墙地交接位置已按要求做加强处理。',
  '第一遍防水层涂刷均匀，没有漏刷、开裂、起泡和明显破损，厚度符合设计及材料要求。',
  '第一遍防水完成后进行第一次闭水试验，时间不少于 72 小时；记录开始时间、结束时间和水位，并检查楼下顶面及相邻墙面，没有渗漏或湿痕才算通过。',
  '第一次闭水试验通过后进行卫生间回填，并记录回填前后的现场情况。',
  '卫生间回填完成后再做一遍防水，检查防水范围、关键节点和防水层完整性。',
  '验收通过后做好防水层保护，避免后续施工造成破坏。'
];
const legacyChecks = [...checks.slice(0, -1),
  '第二遍防水完成后进行第二次闭水试验，时间不少于 48 小时；再次记录时间、水位和渗漏检查结果。第二次闭水通过后，才允许本阶段进入最终验收。',
  checks.at(-1)];
const duration = index => index === 1 ? 72 : 0;
const isFinalEvidence = node => node?.nodeIndex === 3 && node.secondCoat === true ||
  node?.nodeIndex === 4 && node.outcome === 'passed';

// History is append-only. A new application starts a fresh cycle. A refill
// replaces the active start and end, leaving the failed attempt in history.
function progress(history) {
  let active = [];
  for (const row of history) {
    if (row.action === 'apply') active = [];
    if (!['waterNode', 'waterCorrect'].includes(row.action)) continue;
    active = advance(active, row);
  }
  return fromActive(active);
}

function advance(active, row) {
  const updated = row.refill || row.outcome === 'failed' || row.secondCoat === true
    ? active.slice(0, row.nodeIndex) : active.slice();
  updated[row.nodeIndex] = row;
  return updated;
}

function fromActive(active) {
  const current = active.slice(0, active[3]?.secondCoat === true ? 4 : 3);
  const last = current.at(-1);
  const refill = last?.nodeIndex === 1 && last.outcome === 'failed';
  const index = refill ? 0 : current.length;
  const next = index < nodes.length ? { index, refill, hours: duration(index),
    label: refill ? '第一次闭水修复后重新注水' : nodes[index] } : null;
  if (next?.hours) {
    const deadlineMs = active[index - 1].occurredMs + next.hours * 3600000;
    next.earliest = time(new Date(Math.ceil(deadlineMs / 1000) * 1000));
  }
  const editable = current.filter(row => !refill)
    .map(row => ({ index: row.nodeIndex, label: nodes[row.nodeIndex], version: row.version, hours: duration(row.nodeIndex) }));
  const firstPassed = active[1]?.outcome === 'passed' && active[1].occurredMs - active[0]?.occurredMs >= 72 * 3600000;
  return { active, editable, next, ready: !next && firstPassed && active[3]?.secondCoat === true,
    legacyReady: firstPassed && active[3]?.secondCoat !== true && active[4]?.outcome === 'passed' &&
      active[4].occurredMs - active[3]?.occurredMs >= 48 * 3600000 };
}

function record(water, action, form, nowMs) {
  const correcting = action === 'waterCorrect';
  const target = correcting ? water.editable.find(row => row.version === form.correctVersion) : water.next;
  if (!target || target.index !== form.nodeIndex) throw Error('节点进度已变化，请重新查看。');
  if (target.index === 3 && (form.secondCoat !== true || form.outcome)) {
    throw Error('请按新入口记录第二遍防水完成及施工说明。');
  }
  const previous = water.active[target.index];
  const lastMs = Math.max(0, ...water.active.map(row => row.occurredMs));
  if (!Number.isSafeInteger(nowMs) || nowMs < lastMs) throw Error('记录时间早于已保存的节点，请重新核对。');
  if (correcting && (!form.reason?.trim() || form.reason.length > 1000)) throw Error('请填写节点更正原因（最多 1000 字）。');
  const entry = { nodeIndex: target.index, label: target.label, occurredMs: correcting ? previous.occurredMs : nowMs };
  if (target.index === 3) entry.secondCoat = true;
  if (correcting) Object.assign(entry, { label: '更正 · ' + target.label, correctVersion: previous.version, reason: form.reason.trim() });
  entry.occurredText = time(new Date(entry.occurredMs));
  if (target.refill) entry.refill = true;
  if (target.hours) {
    if (!['passed', 'failed'].includes(form.outcome)) throw Error('请选择本次闭水通过或未通过。');
    entry.outcome = form.outcome;
    const elapsed = entry.occurredMs - water.active[target.index - 1].occurredMs;
    if (form.outcome === 'passed' && elapsed < target.hours * 3600000) throw Error('从本次注水起尚未计满 ' + target.hours + ' 小时。');
  }
  return entry;
}
module.exports = { name, checks, legacyChecks, isFinalEvidence, progress, fromActive, advance, record };
