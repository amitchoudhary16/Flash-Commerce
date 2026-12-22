import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAccount } from '../account/Account.jsx';
import { authenticatedRequest } from '../account/session.js';

export default function AddToCart({ productId }) {
  const { user, loading } = useAccount();
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState(false);
  const [error, setError] = useState('');
  async function add() {
    setBusy(true);
    setAdded(false);
    setError('');
    try {
      await authenticatedRequest('/cart/items', { method: 'POST', body: { productId, quantity: 1 } });
      setAdded(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  if (loading) return null;
  if (!user) return <Link className="primary cart-action" to="/login" state={{ from: '/products/' + productId }}>Sign in to add to cart</Link>;
  return <div className="cart-action"><button className="primary" disabled={busy} onClick={add}>
    {busy ? 'Adding…' : 'Add to cart'}</button>
    {added && <p role="status">Added to cart. <Link className="back" to="/cart">View cart</Link></p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
