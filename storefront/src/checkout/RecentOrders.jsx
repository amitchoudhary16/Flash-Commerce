import { Link } from 'react-router-dom';
import { authenticatedRequest } from '../account/session.js';
import { money } from '../shared/money.js';
import { useResource } from '../shared/useResource.js';

export default function RecentOrders() {
  const { data, loading, error } = useResource('/orders', 0, authenticatedRequest);
  return <section className="recent-orders">
    <h2>Recent orders</h2>
    {loading && <p role="status">Loading orders…</p>}
    {error && <p role="alert">{error}</p>}
    {data?.items.length === 0 && <p>You haven’t placed an order yet.</p>}
    {data?.items.map(order => <Link key={order.id} to={'/orders/' + order.id}>
      <div>Order #{order.id.slice(0, 8)}<small>{new Date(order.createdAt).toLocaleDateString('en-IN')}</small></div>
      <strong>{money.format(order.total)}</strong>
    </Link>)}
  </section>;
}
