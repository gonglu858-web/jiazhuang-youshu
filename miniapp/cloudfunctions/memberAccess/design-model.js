const kinds = { render: '效果图', drawing: '施工图', panorama: '720°全景' };
const partBytes = 192 * 1024;
const maxBytes = 8 * 1024 * 1024;
const maxParts = Math.ceil(maxBytes / partBytes);
const partLength = (size, part) => Math.min(partBytes, size - part * partBytes);
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
const text = (value, max) => typeof value === 'string' && value.trim().length <= max ? value.trim() : '';
const formats = { jpg: 'image', jpeg: 'image', png: 'image', pdf: 'pdf', dwg: 'dwg' };
function extension(name) {
  return typeof name === 'string' && name.length <= 120 && /^[^\\/:*?"<>|\x00-\x1f]+\.[a-z0-9]+$/i.test(name)
    ? name.split('.').at(-1).toLowerCase() : '';
}
function format(name) {
  const ext = extension(name);
  return Object.hasOwn(formats, ext) ? formats[ext] : '';
}
const accepts = (kind, file) => kind === 'drawing' ? ['pdf', 'dwg'].includes(file) :
  ['render', 'panorama'].includes(kind) && file === 'image';
function normalize(input) {
  const name = text(input?.name, 120), space = text(input?.space, 240), kind = input?.kind;
  if (!Object.hasOwn(kinds, kind) || !name || !space) throw new Error('请填写资料名称、类型和对应空间。');
  const link = kind === 'panorama' ? text(input.link, 2000) : '';
  if (kind === 'panorama' && !/^https?:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?::\d{1,5})?(?:[/?#][^\s<>"\\\x00-\x1f]*)?$/i.test(link)) {
    throw new Error('请填写有效的 HTTP 或 HTTPS 全景分享链接。');
  }
  return { name, space, kind, link };
}
function validateFiles(kind, files) {
  if (!files.length) throw new Error(kind === 'drawing' ? '每版至少上传一份 PDF 或 DWG。' : '请添加图片。');
  if (files.some(item => !accepts(kind, item.format)) ||
      new Set(files.map(item => item.id)).size !== files.length ||
      (kind === 'drawing' ? new Set(files.map(item => item.format)).size !== files.length :
        files.length > (kind === 'panorama' ? 1 : 9))) throw new Error('请检查资料文件格式和数量。');
}
function matchesHeader(name, data) {
  const start = (...bytes) => bytes.every((value, i) => data[i] === value);
  switch (extension(name)) {
    case 'pdf': return start(37, 80, 68, 70, 45);
    case 'dwg': return start(65, 67, 49, 48) && [data[4], data[5]].every(value => value >= 48 && value <= 57);
    case 'png': return start(137, 80, 78, 71, 13, 10, 26, 10);
    case 'jpg': case 'jpeg': return start(255, 216, 255);
    default: return false;
  }
}
function revision(form, version, files, actorUserId, role, at) {
  return { ...form, version, files, actorUserId, role, at };
}
function currentRow(row) {
  const last = row.history.at(-1);
  return { id: row.id, kind: row.kind, version: row.version, name: last.name, space: last.space };
}
module.exports = { kinds, partBytes, maxBytes, maxParts, partLength, token, extension, format, accepts, normalize,
  validateFiles, matchesHeader, revision, currentRow };
