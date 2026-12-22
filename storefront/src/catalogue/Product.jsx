import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useResource } from '../shared/useResource.js';
import { money } from '../shared/money.js';
import AddToCart from '../cart/AddToCart.jsx';

function ProductImage({ item }) {
  const [failed, setFailed] = useState('');
  return item.imageUrl && failed !== item.imageUrl
    ? <img className="product-image" src={item.imageUrl} alt={item.title} loading="lazy" onError={() => setFailed(item.imageUrl)} />
    : <div className="no-image">Image unavailable</div>;
}

export function ProductCard({ item }) {
  return <Link className="product-card" to={'/products/' + item.id}>
    <ProductImage item={item} />
    <small>{item.category.name}</small>
    <h3>{item.title}</h3><p>{money.format(item.price)}</p>
  </Link>;
}

export function ProductDetail() {
  const { id } = useParams();
  const { loading, error, data: item } = useResource('/products/' + encodeURIComponent(id));
  const stock = useResource('/inventory/' + encodeURIComponent(id));
  return <section className="section"><Link className="back" to="/">← Catalogue</Link>
    {loading && <p role="status">Loading product…</p>}
    {error && <p role="alert">{error}</p>}
    {item && <div className="detail"><ProductImage item={item} /><div>
      <small>{item.category.name}</small><h1>{item.title}</h1><p className="price">{money.format(item.price)}</p>
      {item.description && <p>{item.description}</p>}
      {stock.loading && <p role="status">Checking availability…</p>}
      {stock.error && <p role="alert">{stock.error}</p>}
      {stock.data && <p>{stock.data.available ? stock.data.available + ' available' : 'Out of stock'}</p>}
      {stock.data?.available > 0 && <AddToCart key={item.id} productId={item.id} />}
    </div></div>}
  </section>;
}
