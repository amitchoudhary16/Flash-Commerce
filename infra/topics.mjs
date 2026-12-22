import { kafkaClient, createTopics } from '../backend/events/kafka.js';
import { inputs } from '../backend/events/handlers.js';
import KafkaJS from 'kafkajs';
const { AclResourceTypes: R, AclOperationTypes: O, AclPermissionTypes: P, ResourcePatternTypes: T } = KafkaJS;
const kafka = kafkaClient('setup',process.env.KAFKA_BROKERS);
const prefix = 'flash.v1';
await createTopics(kafka,prefix);
const admin = kafka.admin();
await admin.connect();
try {
  const acl = [];
  function allow(user, resourceType, name, operation) {
    acl.push({ principal: 'User:' + user, host: '*', permissionType: P.ALLOW, resourceType,
      resourceName: prefix + '.' + name, resourcePatternType: T.LITERAL, operation });
  }
  for (const [service,sources] of Object.entries(inputs)) {
    allow(service,R.TOPIC,service,O.WRITE);
    if (Object.keys(sources).length) {
      allow(service,R.GROUP,service,O.READ);
      allow(service,R.TOPIC,'dead-letter',O.WRITE);
      for (const source of Object.keys(sources)) allow(service,R.TOPIC,source,O.READ);
    }
  }
  await admin.createAcls({ acl });
} finally { await admin.disconnect(); }
