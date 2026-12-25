import { spawn } from 'node:child_process';
const children = [];
function start(file, env = {}, args = []) {
  const processChild = spawn(process.execPath, [file, ...args], {
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  children.push(processChild);
  processChild.on('exit', (code) => {
    if (code) shutdown();
  });
}
function shutdown() {
  for (const p of children) p.kill();
}
if (process.connected) process.once('disconnect', shutdown);
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
start('dist/apps/api/main.js', { PORT: '4100' });
start('dist/apps/api/main.js', { PORT: '4101' });
start('dist/apps/simulator/main.js');
if (process.argv.includes('--worker')) start('dist/apps/worker/main.js');
if (process.argv.includes('--web')) start('node_modules/vite/bin/vite.js', {}, ['apps/web']);
