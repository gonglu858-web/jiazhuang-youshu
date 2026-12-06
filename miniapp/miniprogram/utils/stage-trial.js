// 油漆 01 已保存的批次字段、原号和副本路径保持兼容。
const stages = new Map([
  ['油漆施工', { api: 'Painting', field: 'painting', label: '油漆', requestPrefix: 'paint' }],
  ['美缝', { api: 'Grouting', field: 'grouting', label: '美缝', requestPrefix: 'grout' }],
  ['安装与收口', { api: 'Installation', field: 'installation', label: '安装与收口', requestPrefix: 'install' }],
  ['保洁', { api: 'Cleaning', field: 'cleaning', label: '保洁', requestPrefix: 'clean' }]
]);

function configuredTrials(config) {
  return [...stages.values()].flatMap(flow => {
    const batchId = config[flow.field + 'TrialBatchId'];
    return batchId === undefined ? [] : [{ ...flow, batchId }];
  });
}

const batchIdValid = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);

function trialRequest(stage, requestId, operations = 'apply|submit|accept|reject') {
  const flow = stages.get(stage);
  return !!flow && typeof requestId === 'string' &&
    new RegExp('^' + flow.requestPrefix + '-[A-Za-z0-9_-]{1,64}-(' + operations + ')$').test(requestId);
}

module.exports = { stages, configuredTrials, batchIdValid, trialRequest };
