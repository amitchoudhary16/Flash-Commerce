import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import Catalogue from './catalogue/Catalogue.jsx';
import { ProductDetail } from './catalogue/Product.jsx';
import { AccountForm, AccountProvider, Profile, SignedIn, useAccount } from './account/Account.jsx';
import Cart from './cart/Cart.jsx';
import { Checkout, OrderDetails } from './checkout/Checkout.jsx';
import CatalogueEditor from './admin/CatalogueEditor.jsx';
import './style.css';

function App() {
  const { user, loading } = useAccount();
  return <><header><nav className="wrap"><Link className="brand" to="/"><i aria-hidden="true" />Flash Commerce</Link>
    <Link to="/">Catalogue</Link>
    {user && <Link to="/cart">Cart</Link>}
    {user?.role === "ADMIN" && <Link to="/admin">Manage</Link>}
    {!loading && <Link className="account-link" to={user ? "/account" : "/login"}>{user ? "My account" : "Sign in"}</Link>}</nav></header>
    <main className="wrap"><Routes><Route path="/" element={<Catalogue />} />
      <Route path="/products/:id" element={<ProductDetail />} />
      <Route path="/login" element={<AccountForm key="login" />} />
      <Route path="/register" element={<AccountForm key="register" register />} />
      <Route path="/cart" element={<SignedIn><Cart /></SignedIn>} />
      <Route path="/checkout" element={<SignedIn><Checkout /></SignedIn>} />
      <Route path="/orders/:id" element={<SignedIn><OrderDetails /></SignedIn>} />
      <Route path="/account" element={<SignedIn><Profile /></SignedIn>} />
      <Route path="/admin" element={<SignedIn admin><CatalogueEditor /></SignedIn>} />
      <Route path="*" element={<section className="section"><h1>Page not found</h1><Link to="/">Return to catalogue</Link></section>} />
    </Routes></main>
    <footer className="wrap"><a href="/THIRD_PARTY_NOTICES.txt">Third-party notices</a></footer>
  </>;
}
createRoot(document.getElementById('root')).render(<BrowserRouter><AccountProvider><App /></AccountProvider></BrowserRouter>);
