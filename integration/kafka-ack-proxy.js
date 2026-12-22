import { createServer, createConnection } from 'node:net';
import { once } from 'node:events';

// Fixture-only Kafka frame gate. It never stores payloads or credentials in logs.
export async function kafkaAckProxy(host, port) {
  const sockets = new Set();
  let armed;
  const server = createServer(peer => {
    const broker = createConnection({ host, port });
    const pair = [peer, broker];
    for (const socket of pair) {
      sockets.add(socket);
      socket.on('error', () => pair.forEach(connection => connection.destroy()));
      socket.on('close', () => {
        sockets.delete(socket);
        pair.forEach(connection => connection.destroy());
      });
    }
    let produce;
    function frames(source, destination, intercept) {
      let pending = Buffer.alloc(0);
      source.on('data', chunk => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 4) {
          const size = pending.readInt32BE();
          if (size < 0 || size > 4 * 1024 * 1024) {
            source.destroy(new Error('Unexpected fixture Kafka frame size'));
            return;
          }
          if (pending.length < size + 4) return;
          const frame = pending.subarray(0, size + 4);
          pending = pending.subarray(size + 4);
          if (!intercept(frame)) destination.write(frame);
        }
      });
    }
    frames(peer, broker, frame => {
      // Kafka Produce has API key 0. Correlation is in the fixed request header.
      if (!armed || frame.length < 12 || frame.readInt16BE(4) !== 0) return false;
      produce = { ...armed, correlation: frame.readInt32BE(8) };
      armed = undefined;
      if (produce.direction !== 'request') return false;
      produce.hold(broker, frame, produce.correlation);
      return true;
    });
    frames(broker, peer, frame => {
      if (!produce || frame.length < 8 || frame.readInt32BE(4) !== produce.correlation) return false;
      const request = produce;
      produce = undefined;
      request.response.resolve({ correlation: request.correlation, at: performance.now() });
      if (request.direction !== 'response') return false;
      request.hold(peer, frame, request.correlation);
      return true;
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    socketFactory({ onConnect }) {
      return createConnection({ host: '127.0.0.1', port: server.address().port }, onConnect);
    },
    arm(direction) {
      if (armed) throw new Error('A Kafka frame is already armed');
      const blocked = Promise.withResolvers();
      const response = Promise.withResolvers();
      let held;
      armed = { direction, response, hold(socket, frame, correlation) {
        held = () => socket.write(frame);
        blocked.resolve({ correlation, at: performance.now() });
      } };
      return {
        blocked: blocked.promise, brokerResponse: response.promise,
        release() {
          if (!held) throw new Error('No Kafka frame is held');
          const forward = held;
          held = undefined;
          forward();
        }
      };
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  };
}
