// 现场记录媒体处理：相机来源、数量/时长规则、原生 Canvas 2D 时间水印烧入、
// 显式压缩、处理后文件事实量取与受控上传。
// 与云端 site-media-service.js 的规则常量保持一致（集成测试逐字段比对）。
//
// R5 返修：照片确实把设备拍摄时间绘制进「导出的新图像文件」，上传的是该导出文件；
// 压缩/水印任一环节失败即保留原素材并停止该影像上传，不沿用压缩前的失效声明。
// 视频只展示录制时间，不烧入画面；压缩后大小与时长按处理后的文件取得。
// 真机显示效果、压缩率与视频时长真伪仍待平台/真机验证，不宣称水印可防伪造。

const { day, time } = require('./date');
const CARPENTRY_PHOTO_MAX_BYTES = 512 * 1024;

const MEDIA_RULES = Object.freeze({
  MIN_IMAGES: 3,
  MAX_IMAGES: 9,
  MAX_VIDEO_SECONDS: 60,
  MAX_FILE_BYTES: 20 * 1024 * 1024,
  IMAGE_CONTENT_TYPES: Object.freeze(['image/jpeg', 'image/jpg', 'image/png']),
  VIDEO_CONTENT_TYPES: Object.freeze(['video/mp4']),
  TEMP_URL_MAX_AGE_SECONDS: 600,
  UPLOAD_INTENT_TTL_SECONDS: 30 * 60,
  COMPRESSED_IMAGE_QUALITY: 80
});

function plainObject(value) {
  return value !== null && typeof value === 'object' && Object.prototype.toString.call(value) === '[object Object]';
}

function validDeclaredMedia(item) {
  if (!plainObject(item)) return false;
  if (item.mediaType !== 'image' && item.mediaType !== 'video') return false;
  if (typeof item.contentType !== 'string') return false;
  if (item.mediaType === 'image' && !MEDIA_RULES.IMAGE_CONTENT_TYPES.includes(item.contentType)) return false;
  if (item.mediaType === 'video' && !MEDIA_RULES.VIDEO_CONTENT_TYPES.includes(item.contentType)) return false;
  if (!Number.isInteger(item.bytes) || item.bytes <= 0 || item.bytes > MEDIA_RULES.MAX_FILE_BYTES) return false;
  if (typeof item.capturedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(item.capturedAt)) return false;
  if (item.mediaType === 'video') {
    if (!Number.isFinite(item.durationSeconds) || item.durationSeconds <= 0 ||
        item.durationSeconds > MEDIA_RULES.MAX_VIDEO_SECONDS) return false;
  } else if (item.durationSeconds !== 0 && item.durationSeconds !== undefined) {
    return false;
  }
  return true;
}

function mediaError(list) {
  if (!Array.isArray(list) || !list.length) return '请先拍摄现场影像。';
  const images = list.filter(item => item.mediaType === 'image');
  const videos = list.filter(item => item.mediaType === 'video');
  if (images.length + videos.length !== list.length) return '存在不支持的影像类型。';
  if (images.length > MEDIA_RULES.MAX_IMAGES) return `每次最多 ${MEDIA_RULES.MAX_IMAGES} 张照片。`;
  if (list.some(item => item.source !== 'camera' || !item.path || !item.capturedAt || !item.id)) {
    return '只允许设备相机拍摄，且影像需带本地文件与拍摄时间。';
  }
  if (list.some(item => item.processingFailed)) {
    return '有影像处理失败：原素材已保留，但未生成可上传的导出文件，请移除后重新拍摄。';
  }
  if (new Set(list.map(item => item.id)).size !== list.length) return '影像重复，请重新拍摄。';
  if (list.some(item => !validDeclaredMedia(item.declared))) return '影像声明不完整或不符合照片／视频规则。';
  if (images.length < MEDIA_RULES.MIN_IMAGES && videos.length < 1) {
    return `至少拍摄 ${MEDIA_RULES.MIN_IMAGES} 张照片或录制 1 段视频。`;
  }
  return '';
}

function uid() { return `m-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`; }

// 只允许相机来源；设备返回的大小/时长/临时路径作为「客户端声明」，
// 不能当作服务端已核验的媒体事实。
async function capture(type) {
  if (typeof wx.chooseMedia !== 'function') throw new Error('当前基础库不支持相机接口，请到真机核验，本机示例不可用。');
  const result = await wx.chooseMedia({
    count: 1, mediaType: [type], sourceType: ['camera'],
    maxDuration: MEDIA_RULES.MAX_VIDEO_SECONDS, sizeType: ['compressed'], camera: 'back'
  });
  const files = (result && result.tempFiles) || [];
  if (!files.length) return [];
  const capturedAt = time();
  return files.map(file => {
    const bytes = Number(file.size);
    const durationSeconds = type === 'video' ? Number(file.duration) : 0;
    return {
      id: uid(), mediaType: type, source: 'camera', path: file.tempFilePath,
      capturedAt, duration: durationSeconds,
      declared: {
        mediaType: type,
        contentType: type === 'image' ? 'image/jpeg' : 'video/mp4',
        bytes: Number.isInteger(bytes) && bytes > 0 ? bytes : 0,
        durationSeconds, capturedAt
      }
    };
  });
}

// 整改提交等允许相册／文件来源的场景：选择一张照片，来源由调用方指定并写入声明。
// 选择时间作为上传时间，不冒充设备拍摄时间；取消返回空数组，非 JPG／PNG 抛错。
function imageContentType(name, declaredType) {
  if (typeof declaredType === 'string' && MEDIA_RULES.IMAGE_CONTENT_TYPES.includes(declaredType)) {
    return declaredType;
  }
  const text = String(name || '').toLowerCase();
  if (/\.png$/.test(text)) return 'image/png';
  if (/\.jpe?g$/.test(text)) return 'image/jpeg';
  return '';
}

async function pickPhoto(source) {
  if (source !== 'album' && source !== 'file') throw new Error('影像来源不支持。');
  let file = null;
  if (source === 'album') {
    if (typeof wx.chooseMedia !== 'function') {
      throw new Error('当前基础库不支持相册选择，请到真机核验。');
    }
    const result = await wx.chooseMedia({ count: 1, mediaType: ['image'],
      sourceType: ['album'], sizeType: ['compressed'] });
    const files = (result && result.tempFiles) || [];
    if (!files.length) return [];
    file = files[0];
  } else {
    if (typeof wx.chooseMessageFile !== 'function') {
      throw new Error('当前基础库不支持文件选择，请到真机核验。');
    }
    const result = await wx.chooseMessageFile({ count: 1, type: 'all' });
    const files = (result && result.tempFiles) || [];
    if (!files.length) return [];
    file = files[0];
  }
  const path = source === 'album' ? file.tempFilePath : file.path;
  // 相册入口已由平台限定图片；文件入口可能选到其他类型，必须按扩展名／类型拒绝。
  const contentType = imageContentType(file.name || path, file.type) ||
    (source === 'album' ? 'image/jpeg' : '');
  if (!path || !contentType) {
    throw new Error('所选文件不是 JPG 或 PNG 图片，请重新选择。');
  }
  const uploadedAt = time();
  const bytes = Number(file.size);
  return [{
    id: uid(), mediaType: 'image', source, path, capturedAt: uploadedAt, duration: 0,
    declared: {
      mediaType: 'image', contentType, bytes: Number.isInteger(bytes) && bytes > 0 ? bytes : 0,
      durationSeconds: 0, capturedAt: uploadedAt
    }
  }];
}

// 视频来源：相册与聊天文件都只接受 MP4；选择阶段不取上传时间，页面在首次提交时冻结。
function videoContentType(name, declaredType) {
  if (typeof declaredType === 'string' && MEDIA_RULES.VIDEO_CONTENT_TYPES.includes(declaredType)) {
    return declaredType;
  }
  const text = String(name || '').toLowerCase();
  if (/\.mp4$/.test(text)) return 'video/mp4';
  return '';
}

async function pickVideo(source) {
  if (source !== 'album' && source !== 'file') throw new Error('影像来源不支持。');
  let file = null;
  if (source === 'album') {
    if (typeof wx.chooseMedia !== 'function') {
      throw new Error('当前基础库不支持相册选择，请到真机核验。');
    }
    const result = await wx.chooseMedia({ count: 1, mediaType: ['video'],
      sourceType: ['album'], sizeType: ['compressed'],
      maxDuration: MEDIA_RULES.MAX_VIDEO_SECONDS });
    const files = (result && result.tempFiles) || [];
    if (!files.length) return [];
    file = files[0];
  } else {
    if (typeof wx.chooseMessageFile !== 'function') {
      throw new Error('当前基础库不支持文件选择，请到真机核验。');
    }
    const result = await wx.chooseMessageFile({ count: 1, type: 'all' });
    const files = (result && result.tempFiles) || [];
    if (!files.length) return [];
    file = files[0];
  }
  const path = source === 'album' ? file.tempFilePath : file.path;
  const contentType = videoContentType(file.name || path, file.type) ||
    (source === 'album' ? 'video/mp4' : '');
  if (!path || !contentType) {
    throw new Error('所选文件不是 MP4 视频，请重新选择。');
  }
  return [{ id: uid(), mediaType: 'video', source, path, capturedAt: '', duration: 0 }];
}

function fileInfo(filePath, maxBytes = MEDIA_RULES.MAX_FILE_BYTES) {
  return new Promise((resolve, reject) => {
    const fsApi = typeof wx.getFileSystemManager === 'function' ? wx.getFileSystemManager() : null;
    if (!fsApi || typeof fsApi.getFileInfo !== 'function') {
      return reject(new Error('无法量取处理后文件大小，已停止该影像上传。'));
    }
    fsApi.getFileInfo({
      filePath,
      success: info => {
        if (!info || !Number.isSafeInteger(info.size) || info.size <= 0 || info.size > maxBytes) {
          return reject(new Error('处理后文件大小不可核实，已停止该影像上传。'));
        }
        resolve(info.size);
      },
      fail: () => reject(new Error('处理后文件不存在或无法量取，已停止该影像上传。'))
    });
  });
}

// 原生 Canvas 2D：把现场拍摄时间或相册／文件的上传时间绘制进像素并导出新的 jpg 文件。
// 官方 wx.canvasToTempFilePath 支持传入 canvas（type="2d" 实例）并返回 tempFilePath；
// 离屏画布用 wx.createOffscreenCanvas 创建，不需要在 WXML 里放可见节点。
async function burnPhotoWatermark(compressedPath, at, source, { maxEdge = Infinity, quality = 0.9 } = {}) {
  if (typeof wx.getImageInfo !== 'function' || typeof wx.createOffscreenCanvas !== 'function' ||
      typeof wx.canvasToTempFilePath !== 'function') {
    throw new Error('当前基础库不支持原生 Canvas 2D 导出，已保留原素材并停止上传。');
  }
  const info = await wx.getImageInfo({ src: compressedPath });
  if (!(info?.width > 0 && info?.height > 0)) throw new Error('无法读取照片尺寸，已保留原素材并停止上传。');
  const scale = Math.min(1, maxEdge / Math.max(info.width, info.height));
  const width = Math.max(1, Math.round(info.width * scale));
  const height = Math.max(1, Math.round(info.height * scale));
  const canvas = wx.createOffscreenCanvas({ type: '2d', width, height });
  if (!canvas || typeof canvas.getContext !== 'function' || typeof canvas.createImage !== 'function') {
    throw new Error('原生画布不可用，已保留原素材并停止上传。');
  }
  const ctx = canvas.getContext('2d');
  const image = canvas.createImage();
  await new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = () => reject(new Error('压缩后照片无法载入画布，已保留原素材并停止上传。'));
    image.src = compressedPath;
  });
  ctx.drawImage(image, 0, 0, width, height);
  const fontSize = Math.max(14, Math.round(width * 0.028));
  const barHeight = Math.ceil(fontSize * 2.1);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
  ctx.fillRect(0, height - barHeight, width, barHeight);
  ctx.font = `${fontSize}px sans-serif`;
  ctx.fillStyle = '#ffffff';
  ctx.fillText(photoWatermarkText(at, source), Math.round(fontSize * 0.6), height - Math.round(fontSize * 0.7));
  const exported = await wx.canvasToTempFilePath({ canvas, fileType: 'jpg', quality });
  if (!exported || typeof exported.tempFilePath !== 'string' || !exported.tempFilePath) {
    throw new Error('照片时间水印导出失败，已保留原素材并停止上传。');
  }
  return exported.tempFilePath;
}

// 照片处理链：压缩 → 烧入时间水印导出 → 量取导出文件事实。
// 现场拍摄用拍摄时间；相册／文件用首次提交时取得的上传时间。任一环节失败都抛错；
// 调用方保留原素材、标记失败、不再沿用旧声明，也不上传。
// 相册／文件在选择阶段只压缩（compressPhoto），水印留到首次提交时按上传时间烧入。
async function compressPhoto(item) {
  if (typeof wx.compressImage !== 'function') {
    throw new Error('当前基础库不支持显式压缩，已保留原素材并停止上传。');
  }
  const compressed = await wx.compressImage({ src: item.path, quality: MEDIA_RULES.COMPRESSED_IMAGE_QUALITY });
  if (!compressed || typeof compressed.tempFilePath !== 'string') {
    throw new Error('照片压缩未返回有效文件，已保留原素材并停止上传。');
  }
  return { path: compressed.tempFilePath };
}

// 对已压缩照片烧入时间水印并量取导出文件事实；at 为拍摄时间或首次上传启动时间。
async function exportPhoto(compressedPath, at, source) {
  const exportedPath = await burnPhotoWatermark(compressedPath, at, source);
  const bytes = await fileInfo(exportedPath);
  return {
    path: exportedPath, bytes, contentType: 'image/jpeg', durationSeconds: 0,
    compressionApplied: true, watermarkApplied: true, sizeVerified: true,
    note: (source === 'album' || source === 'file' ? '上传时间' : '拍摄时间') +
      '已由原生 Canvas 绘制进导出图像；上传的是该导出文件；真机烧录效果待验。'
  };
}

async function processPhoto(item) {
  const compressed = await compressPhoto(item);
  return exportPhoto(compressed.path, item.capturedAt, item.source);
}

// 每一档都从同一份相机压缩图绘制，再量取带水印的 JPEG。
async function processCarpentryPhoto(item, number) {
  const compressed = await compressPhoto(item);
  const settings = [{}, { maxEdge: 1920, quality: 0.8 }, { maxEdge: 1440, quality: 0.75 }];
  let bytes;
  for (const setting of settings) {
    const path = await burnPhotoWatermark(compressed.path, item.capturedAt, item.source, setting);
    try {
      bytes = await fileInfo(path, Number.MAX_SAFE_INTEGER);
    } catch {
      throw new Error(`第 ${number} 张照片无法量取文件大小，请重新拍摄这一张。`);
    }
    if (bytes <= CARPENTRY_PHOTO_MAX_BYTES) return { path, bytes, contentType: 'image/jpeg', durationSeconds: 0 };
  }
  throw new Error(`第 ${number} 张照片压缩后仍有 ${bytes} 字节，超过 512 KiB，请重新拍摄这一张。`);
}

// 视频处理链：官方压缩 → 量取压缩后文件事实（大小、时长）；不烧入画面，只显示时间。
async function processVideo(item) {
  if (typeof wx.compressVideo !== 'function') {
    throw new Error('当前基础库不支持视频压缩，已保留原素材并停止上传。');
  }
  const compressed = await wx.compressVideo({ src: item.path, quality: 'medium' });
  if (!compressed || typeof compressed.tempFilePath !== 'string') {
    throw new Error('视频压缩未返回有效文件，已保留原素材并停止上传。');
  }
  const bytes = await fileInfo(compressed.tempFilePath);
  let durationSeconds;
  if (typeof wx.getVideoInfo === 'function') {
    const video = await wx.getVideoInfo({ src: compressed.tempFilePath });
    durationSeconds = Number(video && video.duration);
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > MEDIA_RULES.MAX_VIDEO_SECONDS) {
    throw new Error('压缩后视频时长不可核实或超过 60 秒，已保留原素材并停止上传。');
  }
  return {
    path: compressed.tempFilePath, bytes, contentType: 'video/mp4', durationSeconds,
    compressionApplied: true, watermarkApplied: false, sizeVerified: true,
    note: '视频仅展示录制时间，不烧入画面；大小与时长按压缩后文件取得，真机效果待验。'
  };
}

function photoWatermarkText(at, source) {
  return `${source === 'album' || source === 'file' ? '上传' : '拍摄'}时间 ${at}`;
}
// 首次启动某张照片上传流程时的设备时间：页面在用户首次明确提交时取一次并冻结，
// 供导出水印、媒体声明与详情展示使用；同一笔重试与恢复沿用该值，不随云端完成时间漂移。
function uploadStartedAt() { return time(); }
function videoTimeText(capturedAt, durationSeconds) { return `录制时间 ${capturedAt} · ${durationSeconds} 秒`; }

// 上传到服务端签发的一次性路径；不返回永久链接，不接受客户端自定路径。
// filePath 必须是「处理后导出文件」，且影像必须已完成处理链。
async function upload(cloudPath, filePath, envId) {
  if (!wx.cloud || typeof wx.cloud.uploadFile !== 'function') {
    const error = new Error('云存储上传能力不可用，已停止；不会回落本机假成功。');
    error.code = 'UPLOAD_UNAVAILABLE'; error.kind = 'recoverable'; error.uploadNotWritten = true;
    throw error;
  }
  let result;
  try {
    result = await wx.cloud.uploadFile({ cloudPath, filePath, config: { env: envId } });
  } catch (error) {
    // 微信的原文可能包含本机路径、对象地址或签名。只传递数字诊断码。
    const message = error?.errMsg || error?.message;
    const codePrefix = typeof message === 'string' && /^(?:cloud\.)?uploadFile:fail\s+errCode\s*[:=]\s*(-?\d{1,10})(?=\s|,|$)/i.exec(message);
    const platformCode = [error?.errCode, error?.errno, error?.code, codePrefix?.[1]]
      .find(value => (typeof value === 'number' || typeof value === 'string') && /^-?\d{1,10}$/.test(String(value)));
    const denied = typeof message === 'string' && /^(?:cloud\.)?uploadFile:fail\s+(?:permission denied|auth deny)$/i.test(message);
    const detail = denied ? '，上传权限被拒绝' : '';
    const failure = new Error('影像上传失败' + detail + (platformCode == null ? '' : '（平台错误码 ' + platformCode + '）') + '。');
    failure.platformCode = platformCode == null ? '' : String(platformCode);
    failure.uploadNotWritten = denied;
    failure.code = 'UPLOAD_FAILED'; failure.kind = 'recoverable';
    throw failure;
  }
  if (!result || typeof result.fileID !== 'string' || !result.fileID) {
    const failure = new Error('上传未返回文件 ID，已停止；已确认文件保留。');
    failure.code = 'UPLOAD_FAILED'; failure.kind = 'recoverable';
    throw failure;
  }
  return result.fileID;
}

module.exports = {
  MEDIA_RULES, validDeclaredMedia, mediaError, capture, pickPhoto, pickVideo,
  processPhoto, compressPhoto, exportPhoto, processVideo, burnPhotoWatermark,
  processCarpentryPhoto, CARPENTRY_PHOTO_MAX_BYTES,
  upload, photoWatermarkText, uploadStartedAt, videoTimeText, uid, day
};
