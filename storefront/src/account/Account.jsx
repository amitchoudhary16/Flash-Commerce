import { createContext, useContext, useEffect, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { request } from '../shared/api.js';
import { authenticatedRequest, logout } from './session.js';
import RecentOrders from '../checkout/RecentOrders.jsx';

const Session = createContext(null);
export const useAccount = () => useContext(Session);

export function AccountProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  async function restore() {
    setLoading(true);
    setError('');
    try {
      setUser((await authenticatedRequest('/auth/me')).user);
    } catch (err) {
      if (err.status === 401) setUser(null);
      else setError(err.message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    restore();
    const expire = () => setUser(null);
    window.addEventListener('session-expired', expire);
    return () => window.removeEventListener('session-expired', expire);
  }, []);
  return <Session.Provider value={{ user, setUser, loading, error, restore }}>{children}</Session.Provider>;
}

export function SignedIn({ children, admin = false }) {
  const location = useLocation();
  const { user, loading, error, restore } = useAccount();
  if (loading) return <p className="section" role="status">Checking session…</p>;
  if (error) return <section className="section"><p role="alert">{error}</p><button className="secondary" onClick={restore}>Retry</button></section>;
  if (!user) return <Navigate to="/login" state={{ from: location.pathname }} replace />;
  if (admin && user.role !== 'ADMIN') return <Navigate to="/account" replace />;
  return children;
}

export function AccountForm({ register = false }) {
  const { user, setUser, loading } = useAccount();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const { state } = useLocation();
  const from = state?.from;
  const destination = ['/cart', '/checkout'].includes(from) || /^\/(products|orders)\/[a-f0-9-]{36}$/i.test(from)
    ? from : '/account';
  if (user) return <Navigate to={destination} replace />;
  async function submit(event) {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setError('');
    try {
      const result = await request(register ? '/auth/register' : '/auth/login', { method: 'POST', body });
      setUser(result.user);
      navigate(destination, { replace: true });
    } catch (err) {
      setError(err.status === 401 ? 'Email or password was incorrect.' : err.message);
    } finally {
      setBusy(false);
    }
  }
  return <section className="account-panel"><h1>{register ? 'Create an account' : 'Welcome back'}</h1>
    <form onSubmit={submit} className="stack">
      {register && <label>Name<input name="name" autoComplete="name" maxLength="100" required /></label>}
      <label>Email<input name="email" type="email" autoComplete="email" maxLength="254" required /></label>
      <label>Password<input name="password" type="password" minLength={register ? 15 : 1}
        autoComplete={register ? 'new-password' : 'current-password'} required />
        {register && <small>Use at least 15 characters.</small>}</label>
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={busy || loading}>{register ? 'Create account' : 'Sign in'}</button>
    </form>
    <p className="form-link">{register ? 'Already registered? ' : 'New here? '}
      <Link to={register ? '/login' : '/register'} state={{ from: destination }}>{register ? 'Sign in' : 'Create an account'}</Link></p>
  </section>;
}

export function Profile() {
  const { user, setUser } = useAccount();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  async function signOut() {
    setBusy(true);
    try {
      await logout();
    } catch (err) {
      if (err.status !== 401) { setError(err.message); setBusy(false); return; }
    }
    setUser(null);
    navigate('/');
  }
  return <section className="account-panel"><h1>Your account</h1>
    <dl className="profile-list"><dt>Name</dt><dd>{user.name}</dd><dt>Email</dt><dd>{user.email}</dd></dl>
    <RecentOrders />
    {error && <p role="alert">{error}</p>}
    <button className="secondary" disabled={busy} onClick={signOut}>Sign out</button>
  </section>;
}
