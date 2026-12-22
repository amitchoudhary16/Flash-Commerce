import { Payment } from './Payment.jsx';
import { useState, useEffect } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useAccount } from '../account/Account.jsx';
import { authenticatedRequest } from '../account/session.js';
import { money, paise } from '../shared/money.js';
import { useResource } from '../shared/useResource.js';

function OrderSummary({ order, children }) {
  return <div className="order-layout">
    <ul aria-label="Order items">
      {order.items.map(item => <li className="order-line" key={item.productId}>
        <div>
          <h3>{item.title}</h3>
          <small>{item.quantity} × {money.format(item.unitPrice)}</small>
        </div>
        <strong>{money.format(paise(item.unitPrice) * item.quantity / 100)}</strong>
      </li>)}
    </ul>
    <aside className="order-panel stack">
      <div className="order-total">Total <strong>{money.format(order.total)}</strong></div>
      {children}
    </aside>
  </div>;
}

export function Checkout() {
  const { user } = useAccount();
  const navigate = useNavigate();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(null);
  const { data, loading, error } = useResource('/checkout', revision, authenticatedRequest);

  function reviewAgain() {
    setFailure(null);
    setRevision(value => value + 1);
  }

  async function placeOrder() {
    setBusy(true);
    setFailure(null);
    try {
      const body = { cartVersion: data.cartVersion, quoteId: data.quoteId };
      const result = await authenticatedRequest('/checkout', { method: 'POST', body });
      navigate('/orders/' + result.id, { replace: true, state: { cartCleared: result.cartCleared } });
    } catch (err) {
      setFailure(err);
      setBusy(false);
    }
  }

  return <section className="section order-page">
    <Link className="back" to="/cart">← Back to cart</Link>
    <h1>Review your order</h1>
    {loading && <p role="status">Checking items and prices…</p>}
    {error && <div role="alert">{error} <button className="secondary" onClick={reviewAgain}>Retry</button></div>}
    {data && <OrderSummary order={data}>
      <div><strong>{user.name}</strong><small>{user.email}</small></div>
      <p>Stock is reserved before payment.</p>
      {failure && <p role="alert">{failure.message}</p>}
      {failure?.status === 409
        ? <button className="primary" onClick={reviewAgain}>Review changes</button>
        : <button className="primary" disabled={busy} onClick={placeOrder}>{busy ? 'Placing order…' : 'Place order'}</button>}
    </OrderSummary>}
  </section>;
}

export function OrderDetails() {
  const { id } = useParams();
  const { state } = useLocation();
  const [revision, setRevision] = useState(0);
  const { data, loading, error } = useResource('/orders/' + encodeURIComponent(id), revision, authenticatedRequest);
  useEffect(() => {
    if (!['RESERVING_STOCK','PAID','CONFIRMING_STOCK'].includes(data?.state)) return;
    const timer = setTimeout(() => setRevision(value => value + 1), 3500);
    return () => clearTimeout(timer);
  }, [data, revision]);
  return <section className="section order-page">
    <Link className="back" to="/account">← My account</Link>
    {loading && <p role="status">Loading order…</p>}
    {error && <div role="alert">{error} <button className="secondary" onClick={() => setRevision(revision + 1)}>Retry</button></div>}
    {data && <>
      <h1>Order placed</h1>
      <p className="order-number">Order #{data.id}</p>
      {state?.cartCleared === false && <p role="status">
        Your cart clears after payment confirmation. <Link className="back" to="/cart">Check your cart</Link> before ordering again.
      </p>}
      <OrderSummary order={data}>
        <div>
          <strong>{data.state[0] + data.state.slice(1).toLowerCase().replaceAll('_', ' ')}</strong>
          <small>{new Date(data.createdAt).toLocaleString('en-IN')}</small>
        </div>
        {data.state === 'AWAITING_PAYMENT' && <Payment order={data} refresh={() => setRevision(value => value + 1)} />}
        {data.payments?.map((p, index) => <small key={index}>{p.status} {p.providerPaymentId}{p.refundId && ` · Refund ${p.refundId}`}</small>)}
        <Link className="primary" to="/">Continue shopping</Link>
      </OrderSummary>
    </>}
  </section>;
}
