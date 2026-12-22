// Only this short-lived container sees every secret volume.
import fs from 'node:fs';
import { randomBytes, generateKeyPairSync } from 'node:crypto';
const services = ['auth','product','cart','checkout','inventory'];
process.umask(0o077);
function persist(path, create, uid) {
  if (!fs.existsSync(path)) {
    fs.writeFileSync(path + '.new', create(), { mode: 0o400 });
    fs.chownSync(path + '.new', uid, uid);
    fs.renameSync(path + '.new', path);
  }
  return fs.readFileSync(path, 'utf8');
}
function password(name) {
  return persist('/secrets/master/' + name, () => randomBytes(32).toString('hex'), 0);
}
function file(target, name, value, uid = 1000) {
  persist('/secrets/' + target + '/' + name, () => value, uid);
}
const postgres = password('postgres'), migration = password('migration'), replication = password('replication');
file('db','postgres',postgres,999);
file('db','migration',migration,999);
file('db','replication',replication,999);
file('replica','replication',replication,999);
file('migration','env','MIGRATION_PASSWORD=' + migration);
const productToken = password('product-token');
const users = ['broker','product','inventory','checkout','cart'];
const kafkaPass = Object.fromEntries(users.map(s => [s,password('kafka-' + s)]));
file('kafka','jaas.conf','KafkaServer { org.apache.kafka.common.security.plain.PlainLoginModule required username="broker" password="' + kafkaPass.broker + '" ' +
  users.map(s => 'user_' + s + '="' + kafkaPass[s] + '"').join(' ') + '; };');
file('topics','env','KAFKA_USER=broker\nKAFKA_PASSWORD=' + kafkaPass.broker);
file('kafka','client.properties','security.protocol=SASL_PLAINTEXT\nsasl.mechanism=PLAIN\nsasl.jaas.config=org.apache.kafka.common.security.plain.PlainLoginModule required username="broker" password="' + kafkaPass.broker + '";');
const acl = ['user default off'];
for (const service of services) {
  const env = [];
  if (service !== 'cart') {
    const pass = password('db-' + service);
    file('db',service,pass,999);
    const url = 'postgresql://fc_' + service + ':' + pass + '@postgres:5432/flash_' + service;
    env.push((service === 'auth' ? '' : service.toUpperCase() + '_') + 'DATABASE_URL=' + url);
    if (service === 'product') env.push('PRODUCT_READ_URL=' + url.replace('@postgres:', '@replica:'));
  }
  if (service !== 'auth') env.push('KAFKA_USER=' + service, 'KAFKA_PASSWORD=' + kafkaPass[service]);
  if (['product','checkout'].includes(service)) env.push('PRODUCT_SERVICE_TOKEN=' + productToken);
  if (service === 'inventory') env.push('INVENTORY_SERVICE_TOKEN=' + password('inventory-token'));
  if (['product','cart'].includes(service)) {
    const pass = password('redis-' + service);
    env.push('REDIS_URL=redis://' + service + ':' + pass + '@redis:6379');
    const rules = service === 'product' ? '~catalogue:* +get +set' :
      '~cart:* ~paid-order:* ~checkout-event:* +eval +hget +hlen +hset +hdel +del +expire +hgetall +exists +mset';
    acl.push('user ' + service + ' on >' + pass + ' +ping +hello +client|setinfo ' + rules);
  }
  file(service,'env',env.join('\n'));
}
file('redis','users.acl',acl.concat('user probe on >' + password('redis-probe') + ' +ping').join('\n'),999);
file('redis','probe',password('redis-probe'),999);
persist('/secrets/auth/signing.pem', () => generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }), 1000);

// Keep existing ACL rules and install a separate snapshot credential.
const backupPassword = password('redis-backup');
file('redis-backup', 'password', backupPassword, 999);
const aclPath = '/secrets/redis/users.acl';
const currentAcl = fs.readFileSync(aclPath, 'utf8');
if (!/^user backup /m.test(currentAcl)) {
  fs.writeFileSync(aclPath + '.next', currentAcl + '\nuser backup on >' + backupPassword + ' +sync +replconf\n', { mode: 0o400 });
  fs.chownSync(aclPath + '.next', 999, 999);
  fs.renameSync(aclPath + '.next', aclPath);
}

// Auth credentials are separate from the cached commerce environment file so
// deployments can add them to already initialized secret volumes.
const authRedisPassword = password('redis-auth');
file('auth', 'redis.env', 'AUTH_REDIS_URL=redis://auth:' + authRedisPassword + '@redis:6379');
file('auth', 'rate-limit-key', password('auth-rate-limit-key'));
const redisAcl = fs.readFileSync(aclPath, 'utf8');
if (!/^user auth /m.test(redisAcl)) {
  fs.writeFileSync(aclPath + '.next', redisAcl +
    '\nuser auth on >' + authRedisPassword + ' ~auth-rate:* +ping +hello +client|setinfo +eval +get +incr +pexpire +pttl\n',
    { mode: 0o400 });
  fs.chownSync(aclPath + '.next', 999, 999);
  fs.renameSync(aclPath + '.next', aclPath);
}
