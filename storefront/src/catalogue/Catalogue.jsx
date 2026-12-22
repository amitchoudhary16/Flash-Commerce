import { Link, useSearchParams } from 'react-router-dom';
import { useResource } from '../shared/useResource.js';
import { ProductCard } from './Product.jsx';

export default function Catalogue() {
  const [params, setParams] = useSearchParams();
  const categories = useResource('/categories');
  const { data, error, loading } = useResource('/products?' + params);
  function apply(event) {
    event.preventDefault();
    const next = new URLSearchParams();
    for (const [name, value] of new FormData(event.currentTarget)) {
      if (value.trim()) next.set(name, value.trim());
    }
    setParams(next);
  }
  function nextPage() {
    const next = new URLSearchParams(params);
    next.set('cursor', data.nextCursor);
    setParams(next);
    document.getElementById('catalogue').scrollIntoView();
  }

  return <>
    <section className="hero"><div><h1>The everyday<br /><em>collection.</em></h1>
      <a className="primary" href="#catalogue">Explore catalogue <span aria-hidden="true">↘</span></a>
    </div></section>
    <section id="catalogue" className="section"><h2>Shop the catalogue</h2>
      <form key={params.toString()} onSubmit={apply} className="filters">
        <label>Search<input name="q" type="search" placeholder="Search products" defaultValue={params.get('q') || ''} /></label>
        <label>Category<select name="category" key={categories.data ? 'loaded' : 'loading'} defaultValue={params.get('category') || ''}>
          <option value="">All categories</option>{categories.data?.items.map(c => <option key={c.id} value={c.slug}>{c.name}</option>)}
        </select></label>
        <label>Min price (₹)<input type="number" name="minPrice" min="0" step=".01" placeholder="0" defaultValue={params.get('minPrice') || ''} /></label>
        <label>Max price (₹)<input type="number" name="maxPrice" min="0" step=".01" placeholder="Any" defaultValue={params.get('maxPrice') || ''} /></label>
        <label>Sort by<select name="sort" defaultValue={params.get('sort') || ''}>
          <option value="">Name A–Z</option><option value="name-desc">Name Z–A</option>
          <option value="price-asc">Price: low to high</option><option value="price-desc">Price: high to low</option>
        </select></label><button className="primary">Apply</button>
      </form>
      {categories.error && <p role="alert">Categories: {categories.error}</p>}
      {loading && <p role="status">Loading catalogue…</p>}{error && <p role="alert">{error}</p>}
      {data && (data.items.length ? <div className="product-grid">{data.items.map(item => <ProductCard key={item.id} item={item} />)}</div>
        : <div className="empty"><h3>{params.size ? 'No matching products' : 'The catalogue is empty'}</h3>
          {params.size > 0 && <Link to="/">Clear filters</Link>}</div>)}
      {data?.nextCursor && <button className="secondary" onClick={nextPage}>Next page →</button>}
    </section>
  </>;
}
