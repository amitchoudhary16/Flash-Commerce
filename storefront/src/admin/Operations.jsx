import { useState } from 'react';
import { authenticatedRequest } from '../account/session.js';
import { useResource } from '../shared/useResource.js';
import { money } from '../shared/money.js';

export default function Operations({ kind }) {
  const [revision, setRevision] = useState(0);
  const [low, setLow] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const inventory = kind === 'inventory';
  const path = kind === 'orders' ? '/admin/orders' : '/admin/inventory' +
    (inventory ? (low ? '/low-stock' : '') : '/reservations');
  const list = useResource(path, revision, authenticatedRequest);
  const [query, setQuery] = useState('');
  const products = useResource(inventory ? '/products?limit=50' + (query ? '&q=' + encodeURIComponent(query) : '') : null, revision);
  const names = new Map(products.data?.items.map(p => [p.id, p.title]));
  async function adjust(e) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const productId = form.get('productId'), onHand = Number(form.get('onHand'));
    setBusy(true); setError(''); setMessage('');
    try {
      let exists = true;
      try { await authenticatedRequest('/admin/inventory/' + productId); }
      catch (err) { if (err.status !== 404) throw err; exists = false; }
      await authenticatedRequest('/admin/inventory' + (exists ? '/' + productId : ''), {
        method: exists ? 'PATCH' : 'POST', body: exists ? { onHand } : { onHand, productId }
      });
      setMessage('Stock updated.'); setRevision(n => n + 1);
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  return <div className="stack"><h2>{inventory ? 'Stock levels' : 'Latest 100 ' + kind}</h2>
    {inventory && <>
      <label>Find product<input value={query} onChange={e => setQuery(e.target.value)} /></label>
      {products.error && <p role="alert">{products.error}</p>}
      {products.loading && <p role="status">Searching products…</p>}
      {products.data && !products.data.items.length && <p>No matching products.</p>}
      <form className="actions" onSubmit={adjust}>
        <label>Stock product<select name="productId" required>{products.data?.items.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}</select></label>
        <label>On hand<input type="number" min="0" max="2147483647" step="1" required name="onHand" /></label>
        <button className="primary" disabled={busy || !products.data?.items.length}>Update stock</button>
      </form>
      <label><input type="checkbox" checked={low} onChange={e => setLow(e.target.checked)} /> Show low stock only (5 or fewer available)</label>
    </>}
    <button className="secondary" onClick={() => setRevision(n => n + 1)}>Refresh</button>
    {message && <p role="status">{message}</p>}
    {list.loading && <p role="status">Loading {kind}…</p>}
    {(error || list.error) && <p role="alert">{error || list.error}</p>}
    {list.data?.items.length === 0 && <p>No {kind} records found.</p>}
    <ul>{list.data?.items.map(row => <li className="management-row" key={row.id || row.productId}>
      {inventory ? <div><strong>{names.get(row.productId) || row.productId}</strong>
        <small>{row.onHand} on hand · {row.reserved} reserved · {row.available} available</small>
        {row.available <= 5 && <strong>Low stock</strong>}</div> :
        <div><strong>{row.id}</strong><small>{row.state} · {new Date(row.createdAt || row.expiresAt).toLocaleString()}</small>
          {kind === 'orders' && row.payments?.map((payment, index) => <small key={index}>{payment.status} {payment.providerPaymentId} {payment.refundId}{payment.reconcileAttempts >= 5 && ' · Reconciliation needs operator attention'}</small>)}
          {kind === 'orders' ? <p>{money.format(row.total)} · {row.items.map(i => i.title + ' × ' + i.quantity).join(', ')}</p>
            : <p>{row.lines.map(i => i.productId + ' × ' + i.quantity).join(', ')}</p>}</div>}
    </li>)}</ul>
  </div>;
}
