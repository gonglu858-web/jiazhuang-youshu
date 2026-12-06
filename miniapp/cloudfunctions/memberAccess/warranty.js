const labels = { checking: '待跟进', working: '处理中', closed: '已解决' };
const operations = { report: '新建报修', follow: '记录处理进展', close: '确认已解决', comment: '留言' };
const fields = { title: 80, location: 120, description: 1000 };
const roles = ['负责人', '管家', '主业主', '家庭成员', '设计师', '师傅'];
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
const short = (value, size) => typeof value === 'string' && value.trim() && value.trim().length <= size;
const sources = ['camera', 'album', 'file'];
const actorName = value => short(value, 80) && !/[\u0000-\u001f\u007f]/.test(value.trim()) ? value.trim() : '';

function roleFor(operation, current) {
  if (operation === 'report') return ['主业主', '家庭成员'].find(role => current.includes(role));
  if (operation === 'follow') return current.includes('管家') ? '管家' : '';
  if (operation === 'close') return current.includes('主业主') ? '主业主' : '';
  if (operation === 'comment') return current.find(role => roles.includes(role));
}

function available(row, current) {
  if (!row) return roleFor('report', current) ? ['report'] : [];
  return ['follow', 'close', 'comment'].filter(op => roleFor(op, current) &&
    (op === 'comment' || op === 'follow' && ['checking', 'working'].includes(row.status) ||
      op === 'close' && row.status === 'working'));
}

function payload({ operation, form, note }) {
  if (!Object.hasOwn(operations, operation)) throw new Error('请选择售后操作。');
  if (operation === 'report') {
    if (!Object.entries(fields).every(([key, size]) => short(form?.[key], size))) {
      throw new Error('请填写有效的报修标题、位置和问题描述。');
    }
    return { operation, form: Object.fromEntries(Object.keys(fields).map(key => [key, form[key].trim()])), note: '' };
  }
  if (!short(note, 1000)) throw new Error('请填写' + operations[operation] + '说明。');
  return { operation, form: null, note: note.trim() };
}

function summaries(row) {
  return { id: row.id, title: row.form.title, location: row.form.location, version: row.version, status: row.status };
}

function apply(row, input, media, actor, id, at) {
  const version = (row?.version || 0) + 1;
  const { operation, form, note } = input;
  const status = { report: 'checking', follow: 'working', close: 'closed', comment: row?.status }[operation];
  const name = actorName(actor.name);
  const entry = { version, operation, status, note: form?.description || note, actorUserId: actor.id, role: actor.role, at, media,
    ...(name ? { actorName: name } : {}) };
  return { id, form: form || row.form, status, version, history: [...(row?.history || []), entry] };
}
module.exports = { labels, operations, fields, roles, sources, token, short, actorName, roleFor, available, payload, summaries, apply };
