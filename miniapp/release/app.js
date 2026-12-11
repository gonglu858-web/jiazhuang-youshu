const env = '__ENV_ID__';
App({
  onLaunch() {
    try {
      const app = wx.getAccountInfoSync().miniProgram;
      if (app.appId !== '__APP_ID__' || !['develop', 'trial', 'release'].includes(app.envVersion)) return;
      wx.cloud.init({ env });
      this.runtime = { envId: env, appId: app.appId, envVersion: app.envVersion };
      this.ready = true;
    } catch { this.ready = false; }
  },
  async choose(method,options) {
    if (!['chooseMedia','chooseMessageFile'].includes(method) || typeof wx.requirePrivacyAuthorize!=='function')
      throw Error('请更新微信后再选择照片或文件。');
    await new Promise((resolve,reject)=>wx.requirePrivacyAuthorize({success:resolve,
      fail:()=>reject(Error('尚未同意隐私保护指引，未打开相机或文件。可返回首页查看指引。'))}));
    return wx[method](options);
  },
  async request(action, data) {
    if (!this.ready) throw Error('无法核实小程序环境，请重新进入。');
    const { result } = await wx.cloud.callFunction({ name: 'releaseMemberAccess', config: { env },
      data: { ...data, action: 'release:' + action } });
    if (!result || result.ok !== true) {
      const error = Error(result?.message || '读取失败，请稍后重试。');
      error.code = result?.code;
      error.rejected = result?.ok === false && !!result.code && !['SERVER_ERROR','TIMEOUT','NETWORK'].includes(result.code);
      throw error;
    }
    return result;
  }
});
