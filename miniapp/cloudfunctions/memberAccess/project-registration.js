'use strict';

// Both the ordinary service and the shared-function trial use the same initial records.
async function insertProjectRecords(tx, actor, projectId, name, pilot, { add, at, audit, hash, schemaVersion, production = false }) {
  const userId = actor.user._id;
  await add('projects', { _id: projectId, name, ownerUserId: userId, primaryOwnerUserId: null,
    scope: production ? 'production' : pilot ? 'pilot' : 'identity-test', status: 'active', version: 1, createdAt: at(),
    ...(production ? { managerUserId: null, siteRecordWriteMode: 'ready', siteRecordSchemaVersion: 1, siteRecordEpoch: 1,
      issueWriteMode: 'ready', issueSchemaVersion: 1, issueEpoch: 1, stageAcceptanceWriteMode: 'ready' } : {}),
    ...(pilot ? { issueWriteMode: 'maintenance', stageAcceptanceWriteMode: 'maintenance', siteRecordWriteMode: 'maintenance' }
      : { completionMaterials: { schemaVersion: 1, projectId, coverage: 'complete', batches: [] } }),
    scheduleWriteMode: pilot ? 'maintenance' : 'ready', scheduleSchemaVersion: schemaVersion, scheduleEpoch: 1 }, tx);
  await add('project_members', { _id: 'm_' + hash(projectId + ':' + userId).slice(0, 40),
    projectId, userId, roles: ['负责人'], trades: [], status: 'active', joinedAt: at(), version: 1,
    taskDirSchemaVersion: schemaVersion, taskDirGeneration: 0 }, tx);
  await audit(tx, actor.user, '负责人', 'createProject', projectId, userId, null, { name });
}

module.exports = { insertProjectRecords };
