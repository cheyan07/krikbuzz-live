// Docker host only. Restore targets are by construction disposable and disconnected.
import { spawn, execFileSync } from 'node:child_process';
import {
  createReadStream,
  createWriteStream,
  statSync,
  openSync,
  readSync,
  closeSync,
  appendFileSync,
  renameSync,
  mkdtempSync,
  unlinkSync,
  rmdirSync,
  realpathSync,
} from 'node:fs';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { join, dirname, resolve, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 90000,
  }).trim();
const mode = process.argv[2],
  drill = mode === 'drill';
const key = drill ? randomBytes(32) : Buffer.from(process.env.BACKUP_KEY_HEX ?? '', 'hex');
if (key.length !== 32) throw Error('Provide a 32 byte backup key through the secret manager');
const temp = drill ? mkdtempSync(join(tmpdir(), 'krik-drill-')) : null;
const path = drill ? join(temp, 'test.archive.enc') : resolve(process.argv[3] ?? '');
if (!drill) {
  const dir = relative(realpathSync('.'), realpathSync(dirname(path)));
  if (!path.endsWith('.archive.enc') || (!dir.startsWith('..') && !isAbsolute(dir)))
    throw Error('Provide an external .archive.enc path');
}
const containers = [];
const evalDb = (id, js) => docker('exec', id, 'mongosh', '--quiet', 'krikbuzz', '--eval', js);
async function scratch() {
  const id = docker(
    'run',
    '-d',
    '--network',
    'none',
    '--pull',
    'never',
    '--label',
    'krik.restore=temporary',
    'mongo:8.0',
    'mongod',
    '--replSet',
    'rs0',
    '--wiredTigerCacheSizeGB',
    '0.3',
  );
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error('No scratch container');
  containers.push(id);
  for (let n = 0; n < 25; n++) {
    await wait(1000);
    try {
      if (
        evalDb(
          id,
          "try{rs.status()}catch{rs.initiate({_id:'rs0',members:[{_id:0,host:'localhost:27017'}]})} print(db.hello().isWritablePrimary)",
        ) === 'true'
      )
        return id;
    } catch {
      continue;
    }
  }
  throw Error('Scratch replica set failed');
}
async function success(child) {
  const [code] = await once(child, 'exit');
  if (code !== 0) throw Error('Database tools failed');
}
async function dump(id) {
  const other = evalDb(
    id,
    "print(db.getMongo().getDBNames().filter(n=>!['admin','local','config','krikbuzz'].includes(n)).length)",
  );
  if (other !== '0') throw Error('Dedicated cluster required');
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv);
  const partial = path + '.' + randomBytes(6).toString('hex') + '.partial';
  const file = createWriteStream(partial, { flags: 'wx', mode: 0o600 });
  await once(file, 'open');
  file.write(iv);
  const child = spawn(
    'docker',
    ['exec', id, 'mongodump', '--archive', '--gzip', '--oplog', '--quiet'],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  await Promise.all([success(child), pipeline(child.stdout, cipher, file)]);
  appendFileSync(partial, cipher.getAuthTag());
  if (statSync(path, { throwIfNoEntry: false })) throw Error('Use a new timestamped filename');
  renameSync(partial, path);
}
async function verify() {
  const size = statSync(path).size,
    iv = Buffer.alloc(12),
    tag = Buffer.alloc(16),
    fd = openSync(path, 'r');
  try {
    readSync(fd, iv, 0, 12, 0);
    readSync(fd, tag, 0, 16, size - 16);
  } finally {
    closeSync(fd);
  }
  const decrypt = () => createDecipheriv('aes-256-gcm', key, iv).setAuthTag(tag);
  const encrypted = () => createReadStream(path, { start: 12, end: size - 17 });
  // Verify authentication before passing any bytes to database tools.
  await pipeline(encrypted(), decrypt(), async function (s) {
    for await (const bytes of s) void bytes;
  });
  const target = await scratch();
  const proc = spawn(
    'docker',
    [
      'exec',
      '-i',
      target,
      'mongorestore',
      '--archive',
      '--gzip',
      '--oplogReplay',
      '--stopOnError',
      '--quiet',
    ],
    { stdio: ['pipe', 'ignore', 'ignore'] },
  );
  await Promise.all([success(proc), pipeline(encrypted(), decrypt(), proc.stdin)]);
  const check = evalDb(
    target,
    `
 const key={matchId:'demo'}, m=db.matches.findOne(key)
 if(!m)quit(1)
 let seq=0, ends=0,overs=0
 db.balls.find(key).sort({seq:1}).forEach(b=>{
   if(b.seq!==++seq)quit(2)
   if(b.inningsEnd||b.overEnd){
     overs++
     if(!db.settlements.findOne({...key,seq,runs:b.overRuns,cycleId:b.cycleId,innings:b.innings,over:b.over}))quit(3)
   }
   if(b.inningsEnd){
    ends++
    if(!db.archives.findOne({cycleId:b.cycleId,innings:b.innings,'data.total':b.total}))quit(4)
   }
   if(seq===m.seq&&m.state.innings.at(-1).total!==b.total)quit(5)
 })
 if(seq!==m.seq||db.settlements.countDocuments(key)!==overs||db.archives.countDocuments({})!==ends)quit(6)
 print(JSON.stringify({seq,overs,ends}))`,
  );
  console.log('Isolated restore verified', check);
}
try {
  if (drill) {
    const src = await scratch();
    evalDb(
      src,
      `db.matches.insertOne({matchId:'demo',seq:1,state:{innings:[{total:4}]}});const b={matchId:'demo',cycleId:1,innings:1,over:1,seq:1};db.balls.insertOne({...b,inningsEnd:true,total:4,overRuns:4});db.settlements.insertOne({...b,runs:4});db.archives.insertOne({cycleId:1,innings:1,data:{total:4}})`,
    );
    await dump(src);
  } else if (mode === 'backup') {
    const src = docker('compose', '-f', 'compose.production.yml', 'ps', '-q', 'mongo');
    if (!/^[a-f0-9]{64}$/.test(src)) throw Error('No dedicated source');
    await dump(src);
  } else if (mode !== 'verify') throw Error('Choose drill, backup or verify');
  await verify();
} finally {
  for (const id of containers.reverse()) docker('rm', '-fv', id);
  if (drill) {
    if (statSync(path, { throwIfNoEntry: false })) unlinkSync(path);
    rmdirSync(temp);
  }
}
