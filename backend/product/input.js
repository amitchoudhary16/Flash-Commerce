export class CatalogueError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function invalid(message) {
  throw new CatalogueError(400, 'INVALID_INPUT', message);
}

export function id(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    invalid('Expected a UUID.');
  }
  return value;
}

export function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > max) {
    invalid(`Expected text of 1 to ${max} characters.`);
  }
  return value.trim();
}

export function price(value) {
  if (!['number', 'string'].includes(typeof value) || !/^\d{1,10}(\.\d{1,2})?$/.test(String(value))) {
    invalid('Price must be a nonnegative INR amount with up to two decimal places.');
  }
  return String(value);
}

function slug(value) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(text(value, 100))) invalid('Invalid category slug.');
  return value.trim();
}

function imageUrl(value) {
  if (value === null) return null;
  const url = URL.parse(text(value, 2048));
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) invalid('Invalid image URL.');
  return url.href;
}

export function fields(body, kind, partial) {
  const category = kind === 'category';
  const validators = category ? { name: v => text(v, 100), slug } : {
    title: v => text(v, 200), price, categoryId: id, imageUrl,
    description: v => v === null ? null : text(v, 4000)
  };
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length) {
    invalid('Expected a nonempty JSON object.');
  }
  const data = {};
  for (const [key, value] of Object.entries(body)) {
    if (!Object.hasOwn(validators, key)) invalid('Unknown field.');
    data[key] = validators[key](value);
  }
  if (!partial) {
    for (const key of category ? ['name', 'slug'] : ['categoryId', 'title', 'price']) {
      if (!Object.hasOwn(data, key)) invalid(`Missing ${key}.`);
    }
  }
  return data;
}
