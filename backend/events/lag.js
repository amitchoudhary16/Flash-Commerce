// Kafka offsets are int64 strings. Keep arithmetic exact until Prometheus export.
export async function consumerLag(admin, groupId, topics) {
  const committed = await admin.fetchOffsets({ groupId, topics });
  return Promise.all(topics.map(async topic => {
    const offsets = new Map(committed.find(entry => entry.topic === topic)?.partitions
      .map(({ partition, offset }) => [partition, BigInt(offset)]) || []);
    const partitions = await admin.fetchTopicOffsets(topic);
    let available = 0n, truncated = 0n;
    for (const { partition, low, high } of partitions) {
      const start = BigInt(low), end = BigInt(high);
      const position = offsets.get(partition) ?? -1n;
      const next = position > start ? position : start;
      if (end > next) available += end - next;
      if (position >= 0n && start > position) truncated += start - position;
    }
    return { topic, available: Number(available), truncated: Number(truncated) };
  }));
}

export function topicRetention(name, env = process.env) {
  const prefix = name === 'dead-letter' ? 'KAFKA_DLQ' : 'KAFKA_EVENT';
  return ['ms', 'bytes'].map(unit => {
    const setting = prefix + '_RETENTION_' + unit.toUpperCase();
    const value = env[setting] ?? '-1';
    if (!/^(?:-1|[1-9][0-9]*)$/.test(value) || BigInt(value) > 9223372036854775807n) {
      throw new Error(setting + ' must be -1 or a positive int64');
    }
    return { name: 'retention.' + unit, value };
  });
}
