export async function emit(tx, aggregateId, sequence, type, payload = {}) {
  await tx.outboxEvent.createMany({ data: [{ aggregateId, sequence, type, payload }], skipDuplicates: true });
}
