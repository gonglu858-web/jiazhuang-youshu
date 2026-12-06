// 兼容层：仅为历史复核脚本（docs/证据/Codex存储准备4ac6e36复核-20261105.cjs）保留可加载性。
// 真实包（函数与小程序页面）都不引用本文件：权威配置已自包含于
// cloudfunctions/storageCheck/config.js（服务端）与 miniprogram/config.js（客户端）。
'use strict';
module.exports = require('./cloudfunctions/storageCheck/config.js');
