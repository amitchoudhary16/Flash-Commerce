import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function nginxFixture(upstreams) {
  const dir = await mkdtemp(join(tmpdir(), 'flash-nginx-'));
  await mkdir(join(dir, 'logs'));
  let conf = await readFile('infra/nginx/gateway.conf','utf8');
  for (const [name,url] of Object.entries(upstreams)) {
    conf = conf.replaceAll(new RegExp(name + ':[0-9]+','g'), new URL(url).host);
  }
  conf = conf.replace('listen 8080;', 'listen 127.0.0.1:15808;').replace('access_log /dev/stdout','access_log logs/access.log');
  const filename = join(dir, 'nginx.conf');
  await writeFile(filename, 'pid nginx.pid; error_log stderr; events {} http {\n' + conf + '\n}');
  const proc = spawn('nginx',['-p',dir + '/', '-c',filename,'-g','daemon off;'], { stdio: 'inherit' });
  const done = once(proc,'exit');
  const url = 'http://127.0.0.1:15808';
  try {
    for (let i=0;i<50;i++) {
      if (proc.exitCode !== null) break;
      if ((await fetch(url+'/health/live').catch(()=>null))?.ok) return { url, async close() {
        proc.kill('SIGQUIT'); await done; await rm(dir,{recursive:true,force:true});
      } };
      await delay(100);
    }
    throw new Error('Nginx did not start');
  } catch (err) { proc.kill(); await rm(dir,{recursive:true,force:true}); throw err; }
}
