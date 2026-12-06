// 兼容层：仅为历史复核脚本保留可加载性。真实策略实现自包含于
// cloudfunctions/storageCheck/policy.js；函数与离线测试都直接引用包内文件。
'use strict';
module.exports = require('./cloudfunctions/storageCheck/policy.js');
