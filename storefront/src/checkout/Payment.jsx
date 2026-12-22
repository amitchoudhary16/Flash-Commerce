import { useState } from 'react';
import { authenticatedRequest } from '../account/session.js';

let loading;
function loadCheckout() {
  if (!loading) loading = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.onload = resolve;
    script.onerror = () => { loading = undefined; reject(new Error('Could not load Razorpay.')); };
    document.head.appendChild(script);
  });
  return loading;
}

export function Payment({ order, refresh }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const path = '/orders/' + order.id + '/payment';
  async function act(cancel) {
    setBusy(true);
    setError('');
    try {
      if (cancel) {
        await authenticatedRequest(path + '/cancel', { method: 'POST' });
        refresh();
      } else {
        const options = await authenticatedRequest(path, { method: 'POST' });
        await loadCheckout();
        new window.Razorpay({ ...options, name: 'Flash Commerce', retry: { enabled: false },
          modal: { ondismiss: () => { setBusy(false); refresh(); } },
          handler: async body => {
            try { await authenticatedRequest(path + '/verify', { method: 'POST', body }); }
            catch (err) { setError(err.message); }
            finally { setBusy(false); refresh(); }
          }
        }).open();
        return;
      }
    } catch (err) { setError(err.message); }
    setBusy(false);
  }
  return <>
    {error && <p role="alert">{error}</p>}
    <button disabled={busy} onClick={() => act(false)}>Pay with Razorpay</button>
    <button disabled={busy} onClick={() => act(true)}>Cancel order</button>
  </>;
}
