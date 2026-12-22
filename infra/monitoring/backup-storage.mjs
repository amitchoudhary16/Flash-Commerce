import { createServer } from 'node:http';
import { readFile, stat, statfs } from 'node:fs/promises';

const root = '/backups';
const warning = Number(process.env.BACKUP_WARN_PERCENT || 80);
const sources = [
  ['postgres', root, Number(process.env.BACKUP_INTERVAL_SECONDS || 3600)],
  ['redis', root + '/redis', Number(process.env.REDIS_BACKUP_INTERVAL_SECONDS || 3600)]
];

async function health(directory, interval) {
  try {
    const last = Number((await readFile(directory + '/.last-success', 'utf8')).trim());
    const age = Date.now() / 1000 - last;
    if (!Number.isFinite(age) || age < 0 || age >= 2 * interval) return 0;
  } catch { return 0; }
  try {
    await stat(directory + '/.last-failure');
    return 0;
  } catch (error) {
    return Number(error.code === 'ENOENT');
  }
}

createServer(async (req, res) => {
  if (req.url !== '/metrics') {
    res.writeHead(404).end();
    return;
  }
  try {
    const percent = async path => {
      const { blocks, bfree, bavail } = await statfs(path);
      const used = blocks - bfree;
      if (used + bavail <= 0) throw new Error('Filesystem capacity unavailable');
      return Math.ceil(100 * used / (used + bavail));
    };
    const lines = [
      '# TYPE flash_storage_disk_used_percent gauge',
      'flash_storage_disk_used_percent{volume="postgres"} ' + await percent('/pgdata')
    ];
    if (process.env.MONITOR_BACKUPS === '1') {
      lines.push(
        '# TYPE flash_backup_disk_used_percent gauge',
        'flash_backup_disk_used_percent ' + await percent(root),
        '# TYPE flash_backup_disk_warn_percent gauge',
        'flash_backup_disk_warn_percent ' + warning,
        '# TYPE flash_backup_healthy gauge'
      );
      for (const [kind, directory, interval] of sources) {
        lines.push('flash_backup_healthy{kind="' + kind + '"} ' + await health(directory, interval));
      }
    }
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
    res.end(lines.join('\n') + '\n');
  } catch {
    res.writeHead(503).end();
  }
}).listen(9105, '0.0.0.0');
