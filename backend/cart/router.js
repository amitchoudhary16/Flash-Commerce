import { internalFetch } from '../context.js';
import express from 'express';
import { requireCustomer } from '../customer.js';
import { cartOperation } from './store.js';
import { sendError } from '../errors.js';

const conflicts = {
  MISSING_ITEM: 'This item is no longer in your cart.',
  QUANTITY_LIMIT: 'The maximum quantity per product is 99.',
  CART_FULL: 'Your cart can hold up to 50 different products.'
};

export function cartRouter({ client, authUrl, productUrl }) {
  const router = express.Router();
  const cart = express.Router();
  router.use('/api/v1/cart', cart);
  cart.use(requireCustomer(authUrl), express.json({ limit: '2kb' }));

  function handle(action) {
    return async (req, res) => {
      const body = req.body || {};
      const add = action === 'add';
      const checkProduct = add || action === 'set';
      const fields = add ? ['productId', 'quantity'] : action === 'set' ? ['quantity'] : [];
      if (Object.keys(body).some(key => !fields.includes(key))) {
        return sendError(res, 400, 'INVALID_INPUT', 'Unexpected cart fields.');
      }
      let productId = add ? body.productId : req.params.id;
      if (checkProduct || action === 'remove') {
        if (typeof productId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(productId)) {
          return sendError(res, 400, 'INVALID_PRODUCT', 'Invalid product ID.');
        }
        productId = productId.toLowerCase();
      }
      if (checkProduct) {
        if (!Number.isInteger(body.quantity) || body.quantity < 1 || body.quantity > 99) {
          return sendError(res, 400, 'INVALID_QUANTITY', 'Choose a whole quantity from 1 to 99.');
        }
        try {
          const response = await internalFetch(new URL('/api/v1/products/' + productId, productUrl), {
            method: 'HEAD', signal: AbortSignal.timeout(3000), redirect: 'error'
          });
          if (response.status === 404) return sendError(res, 409, 'UNAVAILABLE_PRODUCT', 'This product is unavailable.');
          if (!response.ok) throw new Error();
        } catch {
          return sendError(res, 503, 'PRODUCT_UNAVAILABLE', 'Catalogue temporarily unavailable.');
        }
      }
      try {
        const result = await cartOperation(client, req.customerId, action, {
          productId, quantity: body.quantity, ifMatch: req.get('if-match')
        });
        if (result.conflict === 'CART_CHANGED') {
          return sendError(res, 412, result.conflict, 'The cart has changed.');
        }
        if (result.conflict) return sendError(res, 409, result.conflict, conflicts[result.conflict]);
        if (result.version) res.set('ETag', '"' + result.version + '"');
        res.json(result);
      } catch {
        sendError(res, 503, 'CART_UNAVAILABLE', 'Cart storage temporarily unavailable.');
      }
    };
  }
  cart.get('/', handle('read'));
  cart.post('/items', handle('add'));
  cart.put('/items/:id', handle('set'));
  cart.delete('/items/:id', handle('remove'));
  cart.delete('/', handle('clear'));
  return router;
}
