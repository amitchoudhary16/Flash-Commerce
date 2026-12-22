export async function request(path, { method = 'GET', body, headers, signal } = {}) {
  const response = await fetch('/api/v1' + path, {
    method, signal, credentials: 'same-origin',
    headers: { ...(body && { 'Content-Type': body instanceof Blob ? body.type : 'application/json' }), ...headers },
    body: body instanceof Blob ? body : body && JSON.stringify(body)
  });
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || 'The service is unavailable. Please try again.');
    error.status = response.status;
    throw error;
  }
  return data;
}
