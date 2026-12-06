const { spawn } = require('node:child_process');
const path = require('node:path');

// Used by the local memberAccess host with an explicitly supplied synthetic storage reader.
function createProjectArchiveRuntime({ allowedProjectIds, readMedia, python = 'python', font }) {
  function run(argument, input) {
    return new Promise((resolve, reject) => {
      const worker = spawn(python, ['-B', path.join(__dirname, 'project-archive.py'), argument],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const chunks = [];
      let received = 0;
      const error = [];
      worker.stdout.on('data', chunk => {
        received += chunk.length;
        if (received > 64 * 1024 * 1024) worker.kill();
        else chunks.push(chunk);
      });
      worker.stderr.on('data', chunk => error.push(chunk));
      worker.on('error', reject);
      worker.stdin.on('error', reject);
      worker.on('close', code => {
        if (code === 0) resolve(Buffer.concat(chunks));
        else reject(new Error(Buffer.concat(error).toString('utf8') || '本地生成进程失败。'));
      });
      worker.stdin.end(input);
    });
  }
  return {
    allowedProjectIds, readMedia,
    build: payload => run(font, JSON.stringify(payload)),
    async verify(archive) {
      const names = await run('--verify', archive);
      return JSON.parse(names.toString('utf8'));
    }
  };
}
module.exports = { createProjectArchiveRuntime };
