import pg from 'pg';
import { gauge, increment } from './metrics.js';

const bounds = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2000, 5000];

export function measuredPool(config, role) {
  const peaks = {};
  const checkedOut = new Set();
  function record(pool, event) {
    const states = {
      total: pool.totalCount, idle: pool.idleCount,
      active: checkedOut.size, waiting: pool.waitingCount
    };
    increment('flash_db_pool_events_total', { role, event });
    for (const [state, value] of Object.entries(states)) {
      if (peaks[state] === undefined || value > peaks[state]) {
        peaks[state] = value;
        gauge('flash_db_pool_high_water', { role, state }, value);
      }
    }
  }
  class MeasuredClient extends pg.Client {
    connect(callback) {
      return super.connect(error => {
        if (error) increment('flash_db_pool_events_total', { role, event: 'connection_creation_failed' });
        callback(error);
      });
    }
  }
  class MeasuredPool extends pg.Pool {
    connect(callback) {
      const started = performance.now();
      const queued = this.idleCount === 0 && this.totalCount >= config.max;
      let resolve, reject;
      const completion = callback ? undefined : new Promise((okay, failed) => {
        resolve = okay;
        reject = failed;
      });
      super.connect((error, client, release) => {
        const elapsed = performance.now() - started;
        const result = !error ? 'success'
          : error.message === 'timeout exceeded when trying to connect' ? 'queue_timeout'
          : error.message === 'Connection terminated due to connection timeout' ? 'connection_timeout' : 'other_error';
        const path = queued ? 'queued' : 'immediate_or_new';
        for (const bound of bounds) {
          if (elapsed <= bound) increment('flash_db_pool_acquire_ms_bucket', { role, path, result, le: String(bound) });
        }
        increment('flash_db_pool_acquire_ms_bucket', { role, path, result, le: '+Inf' });
        record(this, 'acquisition_finished');
        if (callback) callback(error, client, release);
        else if (error) reject(error);
        else resolve(client);
      });
      record(this, 'acquisition_requested');
      return completion;
    }
  }
  const pool = new MeasuredPool({ ...config, Client: MeasuredClient });
  pool.on('connect', () => record(pool, 'connect'));
  pool.on('acquire', client => {
    checkedOut.add(client);
    record(pool, 'acquire');
  });
  pool.on('release', (error, client) => {
    checkedOut.delete(client);
    record(pool, error ? 'release_error' : 'release');
  });
  pool.on('remove', client => {
    checkedOut.delete(client);
    record(pool, 'remove');
  });
  return pool;
}
