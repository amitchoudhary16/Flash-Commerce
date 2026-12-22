import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:https';
import express from 'express';
import { createApp } from '../../backend/app.js';
import { listen } from '../fixtures.js';

const dir = await mkdtemp(join(tmpdir(), 'flash-https-')), servers = [];
let proc, exited;
try {
  await mkdir(join(dir, 'logs'));
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-addext','subjectAltName=DNS:localhost','-keyout',join(dir,'privkey.pem'),'-out',join(dir,'fullchain.pem')], { stdio: 'ignore' });
  const routes = express.Router();
  routes.get('/api/v1/auth/me', (req, res) => res.json({ ip: req.ip, secure: req.secure }));
  const upstream = await listen(servers, createApp({ routes, trustedProxies: '127.0.0.1' }));
  let conf = await readFile('infra/nginx/gateway-tls.conf', 'utf8');
  conf = conf.replaceAll('/run/tls', dir).replaceAll('auth:3000', new URL(upstream).host)
    .replace('listen 8443 ssl;', 'listen 127.0.0.1:15443 ssl;').replace('listen 8080;', 'listen 127.0.0.1:15080;')
    .replace('access_log /dev/stdout', 'access_log logs/access.log');
  const filename = join(dir, 'nginx.conf');
  await writeFile(filename, 'pid nginx.pid; error_log stderr; events {} http {\n' + conf + '\n}');
  execFileSync('nginx', ['-p', dir+'/', '-c', filename, '-t']);
  proc = spawn('nginx', ['-p',dir+'/', '-c',filename,'-g','daemon off;'], { stdio: 'inherit' });
  exited = once(proc, 'exit');
  let ready = false;
  for (let n=0;n<50;n++) {
    if ((await fetch('http://127.0.0.1:15080/health/live').catch(()=>null))?.ok) { ready=true; break; }
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.ok(ready);
  const redirect = await fetch('http://127.0.0.1:15080/api/v1/auth/me', { redirect: 'manual' });
  assert.equal(redirect.status,308);
  assert.equal(redirect.headers.get('location'), 'https://127.0.0.1/api/v1/auth/me');
  const ca = await readFile(join(dir,'fullchain.pem'));
  const response = await new Promise((resolve,reject) => {
    const req = request({ hostname:'127.0.0.1', servername:'localhost', port:15443, path:'/api/v1/auth/me', ca,
      headers:{'x-forwarded-for':'198.51.100.88','x-forwarded-proto':'http'} }, res=> {
      let body='';res.on('data',chunk=>body+=chunk);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body}));
    }); req.on('error',reject);req.end();
  });
  assert.equal(response.status,200);
  assert.deepEqual(JSON.parse(response.body), { ip:'127.0.0.1', secure:true });
  assert.equal(response.headers['strict-transport-security'],'max-age=31536000');
  // Exercise certificate reload using the same production reload mechanism.
  execFileSync('nginx',['-p',dir+'/', '-c',filename,'-s','reload']);
  console.log('Verified HTTPS certificate validation, HTTP redirect, HSTS, forwarded-header replacement and Nginx reload.');
} finally {
  if (proc && proc.exitCode === null) { proc.kill('SIGQUIT'); await exited; }
  await Promise.all(servers.map(server=>new Promise(resolve=>server.close(resolve))));
  await rm(dir,{recursive:true,force:true});
}
