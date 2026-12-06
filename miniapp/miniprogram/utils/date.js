const pad = value => String(value).padStart(2, '0');

function day(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function shift(value, offset) {
  const [year, month, date] = value.split('-').map(Number);
  return day(new Date(year, month - 1, date + offset, 12));
}

function validDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, date] = value.split('-').map(Number);
  return day(new Date(year, month - 1, date, 12)) === value;
}

function time(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return `${day(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function beijingTimeText(value) {
  if (typeof value !== 'string' || !value.trim()) return '未记录';
  // 旧资料可能只有日期或没有时区，保留原文，避免重复换算。
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return value;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  const iso = new Date(ms + 8 * 60 * 60 * 1000).toISOString();
  return iso.slice(0, 10) + ' ' + iso.slice(11, 19) + '（北京时间）';
}

module.exports = { day, shift, validDay, time, beijingTimeText };
