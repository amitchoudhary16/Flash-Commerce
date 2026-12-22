import Operations from './Operations.jsx';
import { useState } from 'react';
import { authenticatedRequest } from '../account/session.js';
import { useResource } from '../shared/useResource.js';

function Editor({ kind, item, categories, onSaved, onCancel }) {
  const product = kind === 'products';
  const noun = product ? 'product' : 'category';
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState(null);
  async function save(event) {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(event.currentTarget));
    if (product) {
      body.description = body.description.trim() || null;
      body.imageUrl = body.imageUrl.trim() || null;
    }
    setBusy(true);
    setError('');
    try {
      if (file) {
        if (file.size > 5 * 1024 * 1024) throw new Error('Choose an image smaller than 5 MB.');
        const upload = await authenticatedRequest('/admin/images', { method: 'POST', body: file });
        body.imageUrl = upload.imageUrl;
      }
      await authenticatedRequest('/admin/' + kind + (item.id ? '/' + item.id : ''),
        { method: item.id ? 'PATCH' : 'POST', body });
      onSaved();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }
  return <form className="editor stack" onSubmit={save}>
    <h2>{item.id ? 'Edit' : 'New'} {noun}</h2>
    {product ? <>
      <label>Title<input autoFocus name="title" maxLength="200" defaultValue={item.title} required /></label>
      <label>Price (₹)<input name="price" type="number" min="0" max="9999999999.99" step=".01" defaultValue={item.price} required /></label>
      <div><label htmlFor="product-category">Category</label><select id="product-category" name="categoryId" defaultValue={item.categoryId || ''} required>
        <option value="">Select category</option>{categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select></div>
      <label>Description<textarea name="description" maxLength="4000" defaultValue={item.description || ''} /></label>
      <label>Upload product image<input type="file" accept="image/jpeg,image/png,image/webp" onChange={e => setFile(e.target.files[0])} /></label>
      <label>Image URL<input name="imageUrl" type="url" maxLength="2048" defaultValue={item.imageUrl || ''} /></label>
    </> : <>
      <label>Name<input autoFocus name="name" maxLength="100" defaultValue={item.name} required /></label>
      <label>Slug<input name="slug" pattern="[a-z0-9]+(-[a-z0-9]+)*" maxLength="100" defaultValue={item.slug} required />
        <small>Use lowercase letters, digits and hyphens.</small></label>
    </>}
    {error && <p role="alert">{error}</p>}
    <div className="actions"><button className="primary" disabled={busy}>Save {noun}</button>
      <button type="button" className="secondary" disabled={busy} onClick={onCancel}>Cancel</button></div>
  </form>;
}

function Manager({ kind }) {
  const product = kind === 'products';
  const noun = product ? 'product' : 'category';
  const [revision, setRevision] = useState(0);
  const [cursor, setCursor] = useState('');
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const categories = useResource('/categories', revision);
  const query = new URLSearchParams({ limit: '12' });
  if (search) query.set('q', search);
  if (cursor) query.set('cursor', cursor);
  const productList = useResource(product ? '/products?' + query : null, revision);
  const list = product ? productList : categories;
  function finish(action) {
    setMessage(noun[0].toUpperCase() + noun.slice(1) + ' ' + action + '.');
    setError('');
    setEditing(null);
    setRemoving(null);
    setCursor('');
    setRevision(n => n + 1);
  }
  async function retire() {
    setBusy(true);
    setError('');
    try {
      await authenticatedRequest('/admin/' + kind + '/' + removing.id, { method: 'DELETE' });
      finish('retired');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  if (editing) return <Editor kind={kind} item={editing} categories={categories.data?.items || []}
    onSaved={() => finish('saved')} onCancel={() => setEditing(null)} />;
  return <><div className="management-bar">
    {product && <form className="actions" onSubmit={event => {
      event.preventDefault(); setSearch(new FormData(event.currentTarget).get('q').trim()); setCursor('');
    }}>
      <input name="q" aria-label="Search catalogue" placeholder="Search products" maxLength="100" />
      <button className="secondary">Search</button>
    </form>}
    <button className="primary" disabled={product && !categories.data?.items.length} onClick={() => setEditing({})}>New {noun}</button>
  </div>
    {product && categories.data?.items.length === 0 && <p>Create a category before adding a product.</p>}
    {product && categories.error && <p role="alert">{categories.error}</p>}
    {message && <p role="status">{message}</p>}
    {removing && <div className="confirmation"><p>Retire “{removing.title || removing.name}” from the catalogue?</p>
      <div className="actions"><button className="primary" onClick={retire} disabled={busy}>Confirm retirement</button>
      <button className="secondary" disabled={busy} onClick={() => { setRemoving(null); setError(''); }}>Cancel</button></div></div>}
    {error && <p role="alert">{error}</p>}
    {list.loading && <p role="status">Loading {kind}…</p>}
    {list.error && <p role="alert">{list.error}</p>}
    {list.data?.items.length === 0 && <p className="empty">No {kind} found.</p>}
    <ul>{list.data?.items.map(item => <li className="management-row" key={item.id}>
      <div><strong>{item.title || item.name}</strong><small>{product ? item.category.name + ' · ₹' + item.price : item.slug}</small></div>
      <div className="actions"><button className="secondary" disabled={busy} onClick={() => { setRemoving(null); setEditing(item); }}>Edit</button>
        <button className="text-button" disabled={busy} onClick={() => { setRemoving(item); setError(''); setMessage(''); }}>Retire</button></div>
    </li>)}</ul>
    {list.data?.nextCursor && <button className="secondary" onClick={() => setCursor(list.data.nextCursor)}>Next page →</button>}
    {cursor && <button className="text-button" onClick={() => setCursor('')}>First page</button>}
  </>;
}

export default function CatalogueEditor() {
  const [kind, setKind] = useState('products');
  return <section className="section"><h1>Manage catalogue</h1><div className="tabs">
    {['products', 'categories', 'inventory', 'reservations', 'orders'].map(value => <button key={value} aria-pressed={kind === value}
      onClick={() => setKind(value)}>{value[0].toUpperCase() + value.slice(1)}</button>)}
  </div>{['products','categories'].includes(kind) ? <Manager key={kind} kind={kind} /> : <Operations key={kind} kind={kind} />}</section>;
}
