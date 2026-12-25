import { connect, disconnect } from '../../packages/database/connection.js';
import { sequence } from '../../packages/contracts/index.js';
import { recoverCommentary } from './editor.js';
import { log, report } from '../../packages/shared/config.js';

const seq = sequence.parse(process.argv[2]);
if (!seq || process.argv.length !== 3)
  throw Error('Provide exactly one positive delivery sequence');
try {
  await connect();
  const recovered = await recoverCommentary(seq);
  log.info({ seq, recovered }, 'Commentary receipt lookup');
  if (!recovered) process.exitCode = 1;
} catch (error) {
  report(error);
  process.exitCode = 1;
} finally {
  await disconnect();
}
