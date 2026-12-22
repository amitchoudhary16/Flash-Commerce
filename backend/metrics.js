const samples = new Map();
const types = new Map();

function key(name, labels, type) {
  types.set(name, type);
  const entries = Object.entries(labels).map(([label, value]) => label + '=' + JSON.stringify(value));
  return entries.length ? name + '{' + entries.join(',') + '}' : name;
}

export function increment(name, labels, amount = 1) {
  const metric = key(name, labels, 'counter');
  samples.set(metric, (samples.get(metric) || 0) + amount);
}

export function gauge(name, labels, value) {
  samples.set(key(name, labels, 'gauge'), value);
}

export function metrics(res, ready) {
  const lines = [...types].map(([name, type]) => '# TYPE ' + name + ' ' + type);
  for (const [sample, value] of samples) lines.push(sample + ' ' + value);
  lines.push('# TYPE flash_service_ready gauge', 'flash_service_ready ' + Number(Boolean(ready)));
  res.type('text/plain').send(lines.join('\n') + '\n');
}
