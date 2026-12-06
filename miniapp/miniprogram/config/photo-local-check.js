// 现场照片本机验证页配置：默认关闭。
//
// 用途：在负责人手机上通过「普通预览」手动核对一次「拍一张测试纸 → 产品压缩与时间水印 →
// 导出 JPEG → 本机看图」。它是设备检查页，不是业务记录入口：不上传、不保存相册、
// 不写业务存储、不接受项目或身份参数。
// 门槛复用 utils/env-gate（目标 AppID + 云环境 + develop/trial）；本配置只补充开关，
// 查询参数不能开启或指定文件。门槛只是配置核对，不构成业务身份授权。

module.exports = Object.freeze({
  enabled: false,
  appId: 'wxfb4db1615ac15531',
  envId: 'cloud1-d8gcq5ag39d847723',
  description: '单张测试纸的本机拍照、压缩、时间水印、导出 JPEG 与本机看图验证；非业务记录。'
});
