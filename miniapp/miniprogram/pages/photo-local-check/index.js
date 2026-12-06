// 现场照片本机验证页（默认关闭）。
//
// 只做一件人工链路：拍一张测试纸 → 真实 utils/site-media.js 的压缩与原生 Canvas 时间水印 →
// 对导出的唯一文件额外取一次图像信息并核对 → 本机看图一次。
//
// 复用边界：直接调用真实 siteMedia.capture('image') 与 siteMedia.processPhoto(item)，
// 不复制压缩/水印算法，不调用 record 页，不创建 project/trusted 身份，
// 不调用 upload 或任何云函数、数据库、云存储、网络与业务存储接口。
//
// 门槛：config.enabled 必须为 true，且 utils/env-gate 通过（目标 AppID、目标云环境、develop/trial）。
// 页面与两个方法入口各自复核门槛；查询参数不能开启或指定文件。
//
// 一次性：同一小程序运行期只拍一次、只看一次，用模块内存记录（页面重建仍生效）；
// 小程序进程重启会丢失，因此不宣称跨进程防重，也不使用任何持久键；失败即停止，不引导重启。
//
// 时限：从进入产品处理起计一个 60 秒总截止，「产品处理 + 本页额外导出信息核对」共用该截止，
// 不按阶段重新计时；结果返回时与最终结算前都复核同一截止（定时器回调未执行不是放行条件），
// 到期固定为「未确认」并停止后续动作，迟到结果不改写状态。
//
// 错误投影：所有展示字段统一屏蔽路径/链接/凭据；只保留安全短码与有限整数码；
// 只读自身数据属性（零 getter）；来源按调用位置标注，不按字段存在性猜测设备或产品。

const config = require('../../config/photo-local-check');
const { checkEnvGate } = require('../../utils/env-gate');
const siteMedia = require('../../utils/site-media');

const MAX_IMAGE_DIMENSION = 8192;
const MAX_IMAGE_TOTAL_PIXELS = 32000000;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
// 进入产品处理起的总截止：过程处理与额外导出核对共享，不按阶段重新计满。
const TOTAL_DEADLINE_MS = 60000;
const MAX_SAFE_ERROR_NUMBER = 2147483647;
const JPEG_TYPES = ['jpeg', 'jpg'];
const STAGE_LABELS = Object.freeze({
  capture: '拍摄', process: '产品处理', info: '导出信息', preview: '预览'
});
// 来源只按「本页在哪个边界上收到的错误」标注：
// capture/process 经 utils/site-media 透出，不区分设备还是产品内部；info/preview 由本页直呼平台接口。
const SOURCE_BY_STAGE = Object.freeze({
  capture: '产品处理链返回',
  process: '产品处理链返回',
  info: '设备返回',
  preview: '设备返回'
});
const UNSAFE_LEFT = /wxfile:|cloud:\/\/|https?:\/\/|file:\/\/|ftp:\/\/|\/storage\/|[A-Za-z]:[\\/]|\\\\|AKID|AKSK|SecretKey/i;
// 处理超时的内部标记：与真实结果区分，避免把「未确认」写成成功。
const TIMEOUT = Object.freeze({ timeout: true });

// 同运行期一次性标记：模块内存，页面重建不重置；进程重启即丢失（不跨进程）。
let shotUsed = false;
let previewUsed = false;

function readGate(conf) {
  if (!conf || conf.enabled !== true) {
    return { allowed: false, reason: '本机验证页默认关闭；未启用时不可拍摄或预览。' };
  }
  const gate = checkEnvGate(conf.envId);
  if (!gate.allowed) return { allowed: false, reason: gate.reason };
  if (gate.appId !== conf.appId) {
    return { allowed: false, reason: '仅目标小程序可使用本机验证页。' };
  }
  return { allowed: true, reason: '' };
}

// 只读自身数据属性：不触发 getter、不展开 stack/cause、不遍历原型链。
function ownValue(object, key) {
  if (object === null || object === undefined) return undefined;
  const type = typeof object;
  if (type !== 'object' && type !== 'function') return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    return descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value')
      ? descriptor.value : undefined;
  } catch (error) { return undefined; }
}

// 统一屏蔽本机路径（POSIX/Windows 盘符/UNC）、链接（任何协议）与凭据特征；
// 仍不安全则整体隐藏，不回显原文。
function sanitize(value) {
  if (typeof value !== 'string') return '';
  let text = value.trim().replace(/\s+/g, ' ');
  if (!text) return '';
  text = text.replace(/(?:wxfile|cloud|https?|ftp|sftp|file|data):\/\/[^\s"'<>,;)]+/gi, '(链接已隐藏)');
  text = text.replace(/\b[A-Za-z]:[\\/][^\s"'<>,;)]*/g, '(路径已隐藏)');
  text = text.replace(/\\\\[^\s"'<>,;)]+/g, '(路径已隐藏)');
  text = text.replace(/(?:^|[\s(（])\/(?:[\w.-]+\/)+[\w.-]*/g, ' (路径已隐藏)');
  text = text.replace(/\b(?:AKID|AKSK|sk-)[A-Za-z0-9_+/=-]{8,}/gi, '(凭据已隐藏)');
  text = text.replace(/\b(?:SecretKey|secretKey|secret|token|password|passwd)\b\s*[:=]?\s*[A-Za-z0-9+/=_-]{6,}/gi,
    '(凭据已隐藏)');
  if (UNSAFE_LEFT.test(text)) return '错误信息包含不安全内容，已整体隐藏。';
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

// 安全码：仅接受全大写的有限短码（且排除凭据前缀）或有限整数码。
function safeCode(error) {
  const strings = [ownValue(error, 'code'), ownValue(error, 'errCode')];
  for (const candidate of strings) {
    if (typeof candidate !== 'string') continue;
    if (!/^[A-Z][A-Z0-9_]{0,31}$/.test(candidate)) continue;
    if (/^(?:AKID|AKSK|SECRET|TOKEN|PASSWD)/.test(candidate)) continue;
    return candidate;
  }
  const numbers = [ownValue(error, 'errCode'), ownValue(error, 'errno'), ownValue(error, 'code')];
  for (const candidate of numbers) {
    if (Number.isSafeInteger(candidate) && Math.abs(candidate) <= MAX_SAFE_ERROR_NUMBER) {
      return String(candidate);
    }
  }
  return '';
}

// 失败事实：码受白名单约束，提示统一脱敏；来源只按调用位置给出，不猜设备/产品归属。
function describeError(error, stage) {
  const message = sanitize(ownValue(error, 'message')) || sanitize(ownValue(error, 'errMsg'));
  return {
    code: safeCode(error),
    message: message || '未取得可显示的提示。',
    source: SOURCE_BY_STAGE[stage] || '来源未确认'
  };
}

// 导出文件核对：实际类型、正整数宽高、单边/总像素上限、字节区间、与原路径不同。
function checkExport({ info, processed, originalPath }) {
  const type = ownValue(info, 'type');
  const normalized = typeof type === 'string' ? type.toLowerCase() : '';
  if (!JPEG_TYPES.includes(normalized)) {
    return { ok: false, code: 'EXPORT_TYPE', message: '导出文件的实际类型不是 JPEG，已停止。' };
  }
  const width = ownValue(info, 'width');
  const height = ownValue(info, 'height');
  if (!Number.isSafeInteger(width) || width <= 0 ||
      !Number.isSafeInteger(height) || height <= 0) {
    return { ok: false, code: 'EXPORT_DIMENSIONS', message: '导出文件宽高不是正整数，已停止。' };
  }
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    return { ok: false, code: 'EXPORT_DIMENSION_LIMIT', message: '导出文件单边超过本地接入上限 8192，已停止。' };
  }
  if (width * height > MAX_IMAGE_TOTAL_PIXELS) {
    return { ok: false, code: 'EXPORT_PIXELS_LIMIT', message: '导出文件总像素超过本地接入上限 3200 万，已停止。' };
  }
  const bytes = ownValue(processed, 'bytes');
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_FILE_BYTES) {
    return { ok: false, code: 'EXPORT_BYTES', message: '导出文件字节数不在 0 到 20MiB 之间，已停止。' };
  }
  if (processed.path === originalPath) {
    return { ok: false, code: 'EXPORT_PATH_SAME', message: '导出路径与原路径相同，无法证明生成了新文件，已停止。' };
  }
  return { ok: true, type: normalized, width, height, bytes };
}

Page({
  data: {
    allowed: false, gateMessage: '', busy: false,
    shotUsed: false, previewUsed: false,
    stage: '', stageLabel: '', capturedAt: '',
    contentType: '', width: 0, height: 0, bytes: 0,
    compressionApplied: false, watermarkApplied: false, sizeVerified: false, flagsText: '',
    resultVisible: false, canPreview: false, previewed: false, timeoutUnconfirmed: false,
    errorStage: '', errorSource: '', errorCode: '', errorMessage: '', summary: ''
  },
  onLoad() {
    this.abandoned = false;
    this.epoch = 0;
    this.timer = null;
    this.waiters = [];
    this.deadlineAt = 0;
    this.timedOut = false;
    this.exportPath = '';
    this.refreshGate();
  },
  onUnload() {
    // 离页后不再 setData、不再追加取信息或预览；已启动的原生处理无法取消。
    this.abandoned = true;
    this.epoch += 1;
    this.clearDeadline();
  },
  refreshGate() {
    const gate = readGate(config);
    this.setData({ allowed: gate.allowed, gateMessage: gate.reason,
      shotUsed, previewUsed });
    return gate;
  },
  ensureGate() {
    if (this.abandoned === true) return false;
    const gate = this.refreshGate();
    if (!gate.allowed) { this.setData({ summary: gate.reason }); return false; }
    return true;
  },
  // ---- 60 秒总截止（产品处理 + 额外导出核对共用）----
  beginDeadline() {
    this.clearDeadline();
    this.timedOut = false;
    this.waiters = [];
    this.deadlineAt = Date.now() + TOTAL_DEADLINE_MS;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.timedOut = true;
      const waiters = this.waiters;
      this.waiters = [];
      for (const wake of waiters) wake();
    }, TOTAL_DEADLINE_MS);
  },
  // 收尾计时：正常完成、失败与离页都走这里；未完成的等待按超时释放，避免悬挂。
  clearDeadline() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const waiters = this.waiters || [];
    this.waiters = [];
    for (const wake of waiters) wake();
  },
  deadlineExpired() {
    if (this.timedOut === true) return true;
    return Number.isFinite(this.deadlineAt) && Date.now() >= this.deadlineAt;
  },
  // 结果接收与最终结算共用同一截止：到点即未确认。
  // 定时器回调是宏任务，可能晚于截止时刻才执行，因此「回调未跑」不能当作仍在时限内。
  guardDeadline(snapshot) {
    if (!this.deadlineExpired()) return false;
    this.markUnconfirmed(snapshot);
    return true;
  },
  // 到期后不再发起新的平台调用；已发出的查询不可取消，其结果被丢弃。
  async workWithinDeadline(factory) {
    if (this.deadlineExpired()) return TIMEOUT;
    const pending = factory();
    if (!pending || typeof pending.then !== 'function') return pending;
    return new Promise((resolve, reject) => {
      if (this.deadlineExpired()) {
        pending.then(() => {}, () => {});
        resolve(TIMEOUT);
        return;
      }
      let settled = false;
      const wake = () => { if (settled) return; settled = true; resolve(TIMEOUT); };
      this.waiters.push(wake);
      const detach = () => {
        const index = this.waiters.indexOf(wake);
        if (index >= 0) this.waiters.splice(index, 1);
      };
      // 返回的那一刻再核对截止：成功与拒绝一视同仁，跨过截止一律按未确认处理。
      const accept = run => {
        if (this.deadlineExpired()) { resolve(TIMEOUT); return; }
        run();
      };
      pending.then(value => {
        if (settled) return;
        settled = true; detach(); accept(() => resolve(value));
      }, error => {
        if (settled) return;
        settled = true; detach(); accept(() => reject(error));
      });
    });
  },
  // 记录一次失败并锁定本轮；只在页面仍有效时写页面数据。
  finish(snapshot, stage, error, message, code) {
    if (!this.active(snapshot)) return;
    const detail = error ? describeError(error, stage) : { code: '', message: '', source: '' };
    const hasDetail = !!detail.message;
    const guidance = sanitize(message);
    this.clearDeadline();
    this.setData({
      busy: false, stage, stageLabel: '已停止',
      errorStage: STAGE_LABELS[stage] || '',
      errorSource: hasDetail ? detail.source : '本页记录',
      errorCode: code || detail.code || '',
      errorMessage: hasDetail ? detail.message : (guidance || '已停止。'),
      canPreview: false,
      resultVisible: false,
      summary: hasDetail ? guidance : ''
    });
  },
  // 总截止到期：固定「未确认」，不追加动作，迟到结果不得改写。
  markUnconfirmed(snapshot) {
    if (!this.active(snapshot)) return;
    this.clearDeadline();
    this.epoch += 1;
    this.setData({
      busy: false, stageLabel: '结果未确认',
      timeoutUnconfirmed: true, canPreview: false, resultVisible: false,
      summary: '从进入处理起等待满 60 秒仍未完成：已停止，不再核对、不再预览。已启动的产品处理可能仍在系统内继续，本页无法取消或删除其临时文件。'
    });
  },
  active(snapshot) {
    return this.abandoned !== true && this.epoch === snapshot;
  },
  async capture() {
    if (this.data.busy) return;
    if (!this.ensureGate()) return;
    if (shotUsed) {
      this.setData({ summary: '本次运行已拍摄过一次，已停止；本页不重拍、不自动重试。该限制只保存在本次运行的内存中，小程序进程重启后失效。' });
      return;
    }
    // 同步占用：双击同一个 tick、或拍摄挂起时页面重建，都不会再拍第二次。
    shotUsed = true;
    this.epoch += 1;
    const snapshot = this.epoch;
    this.setData({
      busy: true, shotUsed: true, stage: 'capture', stageLabel: '拍摄中…',
      capturedAt: '', contentType: '', width: 0, height: 0, bytes: 0,
      compressionApplied: false, watermarkApplied: false, sizeVerified: false, flagsText: '',
      resultVisible: false, canPreview: false, previewed: false, timeoutUnconfirmed: false,
      errorStage: '', errorSource: '', errorCode: '', errorMessage: '', summary: ''
    });
    let items;
    try {
      items = await siteMedia.capture('image');
    } catch (error) {
      this.finish(snapshot, 'capture', error, '拍摄没有完成，已停止本轮。');
      return;
    }
    if (!this.active(snapshot)) return;
    if (!Array.isArray(items) || items.length !== 1) {
      this.finish(snapshot, 'capture', null, '未取得恰好一张照片，已停止本轮。');
      return;
    }
    const item = items[0];
    if (!item || typeof item.path !== 'string' || !item.path ||
        typeof item.capturedAt !== 'string') {
      this.finish(snapshot, 'capture', null, '拍摄结果缺少必要字段，已停止本轮。');
      return;
    }
    this.setData({ stage: 'process', stageLabel: '产品压缩与时间水印处理中…' });
    // 总截止从进入产品处理起计，后续导出核对不再重新计时。
    this.beginDeadline();
    let processed;
    try {
      processed = await this.workWithinDeadline(() => siteMedia.processPhoto(item));
    } catch (error) {
      this.finish(snapshot, 'process', error, '产品处理失败，已停止本轮。');
      return;
    }
    if (!this.active(snapshot)) return;
    if (processed === TIMEOUT) { this.markUnconfirmed(snapshot); return; }
    if (!processed || typeof processed.path !== 'string' || !processed.path) {
      this.finish(snapshot, 'process', null, '处理结果缺少导出文件，已停止本轮。');
      return;
    }
    this.setData({ stage: 'info', stageLabel: '核对导出文件…' });
    let info;
    try {
      // 只对导出的唯一文件额外取一次信息；不扫描目录、不写文件。同样受总截止约束。
      info = await this.workWithinDeadline(() => wx.getImageInfo({ src: processed.path }));
    } catch (error) {
      this.finish(snapshot, 'info', error, '导出文件信息读取失败，已停止本轮。');
      return;
    }
    if (!this.active(snapshot)) return;
    if (info === TIMEOUT) { this.markUnconfirmed(snapshot); return; }
    // 接收与最终结算之间不再有等待，但仍复核同一截止：任何跨过截止的结果都不写成功、不开放预览。
    if (this.guardDeadline(snapshot)) return;
    const checked = checkExport({ info, processed, originalPath: item.path });
    if (!checked.ok) {
      this.finish(snapshot, 'info', null, checked.message, checked.code);
      return;
    }
    this.clearDeadline();
    this.exportPath = processed.path;
    const compression = processed.compressionApplied === true;
    const watermark = processed.watermarkApplied === true;
    const sizeOk = processed.sizeVerified === true;
    const capturedAt = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(item.capturedAt)
      ? item.capturedAt : '未取得';
    this.setData({
      busy: false, stage: 'done', stageLabel: '本机检查完成',
      capturedAt, contentType: checked.type,
      width: checked.width, height: checked.height, bytes: checked.bytes,
      compressionApplied: compression, watermarkApplied: watermark, sizeVerified: sizeOk,
      flagsText: `${compression ? '压缩已应用' : '压缩未确认'} / ` +
        `${watermark ? '水印已绘制' : '水印未确认'} / ${sizeOk ? '大小已核对' : '大小未核对'}`,
      resultVisible: true, canPreview: true, summary: ''
    });
  },
  preview() {
    if (!this.ensureGate()) return;
    if (this.data.busy) return;
    if (!this.exportPath || this.data.canPreview !== true) {
      this.setData({ summary: '还没有可查看的导出照片，请先完成一次拍摄与处理。' });
      return;
    }
    if (previewUsed) {
      this.setData({ summary: '本次运行已查看过一次，已停止；本页不重复打开。该限制只保存在本次运行的内存中，小程序进程重启后失效。' });
      return;
    }
    if (typeof wx.previewImage !== 'function') {
      this.finish(this.epoch, 'preview', null, '当前环境不支持本机看图，已停止。');
      return;
    }
    previewUsed = true;
    this.epoch += 1;
    const snapshot = this.epoch;
    const url = this.exportPath;
    this.setData({ previewUsed: true, stage: 'preview', stageLabel: '正在打开本机看图…' });
    try {
      // 只预览该导出文件本身；路径只作内部参数，不出现在页面文字结果里。
      const returned = wx.previewImage({
        urls: [url], current: url,
        fail: error => { this.finish(snapshot, 'preview', error, '本机看图没有成功。'); }
      });
      if (returned && typeof returned.catch === 'function') {
        returned.catch(error => { this.finish(snapshot, 'preview', error, '本机看图没有成功。'); });
      }
      this.setData({ previewed: true, stageLabel: '已请求本机看图',
        summary: '请人工核对：画面中“拍摄时间”一行是否清晰可辨，并与手机当前时间一致。设备时间不等于防伪时间。' });
    } catch (error) {
      this.finish(snapshot, 'preview', error, '本机看图失败，已停止。');
    }
  }
});
