import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { redisFixture } from '../redis-fixture.js';
import { createTopics, kafkaClient } from '../../backend/events/kafka.js';

const redis = await redisFixture();
const prefix = 'flash.process.' + randomUUID();
const brokers = process.env.KAFKA_BROKERS || '127.0.0.1:9092';
const kafka = kafkaClient('process-test', brokers);
const env = { ...process.env, KAFKA_PREFIX: prefix, KAFKA_BROKERS: brokers,
  AUTH_REDIS_SOCKET: redis.client.options.socket.path, CART_REDIS_SOCKET: redis.client.options.socket.path, CATALOGUE_REDIS_SOCKET: redis.client.options.socket.path };
for (const key of ['DATABASE_URL','PRODUCT_DATABASE_URL','CHECKOUT_DATABASE_URL']) {
  const url = new URL(env[key]);
  assert.equal(url.hostname,'127.0.0.1');
  url.pathname='/flash_' + url.username.slice(3) + '_test';
  env[key]=url.href;
}
assert.equal(new URL(env.INVENTORY_DATABASE_URL).pathname,'/flash_inventory_test');
try {
  await createTopics(kafka,prefix);
  for (const [index, name] of ['auth','product','cart','checkout','inventory'].entries()) {
    const port = String(15600 + index);
    const file = name === 'auth' ? 'backend/server.js' : 'backend/' + name + '/server.js';
    const proc = spawn(process.execPath,[file],{ stdio:'inherit',env: { ...env, SERVICE_NAME:name,
      [name === 'auth' ? 'PORT' : name.toUpperCase()+'_PORT']:port } });
    const done = once(proc,'exit');
    try {
      let ready = false;
      for (let i=0;i<200 && proc.exitCode === null;i++) {
        const res = await fetch('http://127.0.0.1:'+port+'/health/ready').catch(()=>null);
        if (res?.ok) { ready=true; break; }
        await delay(200);
      }
      assert.ok(ready, name+' readiness');
    } finally { proc.kill('SIGTERM'); }
    assert.equal((await done)[0],0,name+' graceful exit');
    console.log(name+' independently ready and drained');
  }
} finally {
  await redis.close();
  const admin=kafka.admin();
  await admin.connect();
  try { await admin.deleteTopics({topics:['product','cart','inventory','checkout','dead-letter'].map(k=>prefix+'.'+k)}); }
  finally { await admin.disconnect(); }
}
