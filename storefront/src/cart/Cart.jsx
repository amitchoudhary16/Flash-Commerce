import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { authenticatedRequest } from '../account/session.js';
import { money, paise } from '../shared/money.js';
import { useResource } from '../shared/useResource.js';

function CartLine({ item, product, available, loading, busy, change, draft, edit }) {
  const path = '/cart/items/' + item.productId;
  function update(event) {
    event.preventDefault();
    change(path, 'PUT', { quantity: Number(draft ?? item.quantity) });
  }
  return <li className="cart-line"><div>
    {product ? <Link to={'/products/' + product.id}><h3>{product.title}</h3></Link>
      : <strong>{loading ? 'Loading product…' : 'Product unavailable'}</strong>}
    {available !== undefined && <small>{available} available</small>}
    {product && <small>{money.format(product.price)} each</small>}
  </div><form onSubmit={update} className="quantity-form">
    <label>Quantity<input name="quantity" type="number" min="1" max="99" step="1"
      value={draft ?? item.quantity} onChange={event => edit(event.target.value)} disabled={busy || !product} required /></label>
    <button className="secondary" disabled={busy || !product}>Update</button>
  </form><div className="line-total">
    {product && <strong>{money.format(paise(product.price) * item.quantity / 100)}</strong>}
    <button className="text-button" disabled={busy} onClick={() => change(path, 'DELETE')}>Remove</button>
  </div></li>;
}

export default function Cart() {
  const [cart, setCart] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);
  const [drafts, setDrafts] = useState({});
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setCart(null);
    setDrafts({});
    authenticatedRequest('/cart', { signal: controller.signal })
      .then(setCart).catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [reload]);
  const ids = cart?.items.map(item => item.productId).join(',');
  const details = useResource(ids ? '/products/by-id?ids=' + ids : null, reload);
  const stock = useResource(ids ? '/inventory/by-id?ids=' + ids : null, String(cart?.version) + ':' + reload);
  const availability = new Map(stock.data?.items.map(item => [item.productId, item.available]));
  const enoughStock = stock.data && cart?.items.every(item => (availability.get(item.productId) ?? 0) >= item.quantity);
  const products = new Map(details.data?.items.map(item => [item.id, item]));
  const complete = cart?.items.every(item => products.has(item.productId));
  const edited = cart?.items.some(item => Number(drafts[item.productId] ?? item.quantity) !== item.quantity);
  const subtotal = complete ? cart.items.reduce((sum, item) =>
    sum + paise(products.get(item.productId).price) * item.quantity, 0) : null;

  async function change(path, method, body) {
    setError('');
    setMessage('');
    setBusy(true);
    try {
      setCart(await authenticatedRequest(path, { method, body }));
      setMessage(method === 'PUT' ? 'Quantity updated.' : 'Cart updated.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  return <section className="section cart-page"><Link className="back" to="/">← Catalogue</Link>
    <h1>Your cart</h1>
    {(error || details.error || stock.error) && <div role="alert">{error || details.error || stock.error}{' '}
      <button className="secondary" onClick={() => setReload(n => n + 1)}>Reload cart</button></div>}
    {!cart && !error && <p role="status">Loading cart…</p>}
    {message && <p role="status">{message}</p>}
    {cart?.items.length === 0 && <div className="empty"><h3>Your cart is empty</h3><Link to="/">Browse products</Link></div>}
    {cart?.items.length > 0 && <>
      <ul>{cart.items.map(item => <CartLine key={item.productId} item={item} product={products.get(item.productId)}
        available={stock.data ? availability.get(item.productId) ?? 0 : undefined} loading={details.loading} busy={busy} change={change} draft={drafts[item.productId]}
        edit={value => setDrafts({ ...drafts, [item.productId]: value })} />)}</ul>
      <div className="cart-summary"><button className="text-button" disabled={busy} onClick={() => change('/cart', 'DELETE')}>Clear cart</button>
        {subtotal !== null && <p>Subtotal <strong>{money.format(subtotal / 100)}</strong></p>}</div>
      <div className="cart-footer">
        <small>Saved for seven days after your last cart activity.</small>
        {edited && <p role="status">Update your quantities before checkout.</p>}
        {!complete && !details.loading && !details.error && <p role="status">Remove unavailable items to check out.</p>}
        {stock.loading && <p role="status">Checking available stock…</p>}
        {stock.data && !enoughStock && <p role="status">Reduce quantities or remove unavailable items before checkout.</p>}
        {enoughStock && complete && !edited && !busy && <Link className="primary" to="/checkout">Checkout</Link>}
      </div>
    </>}
  </section>;
}
