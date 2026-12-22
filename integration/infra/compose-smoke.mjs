// Run only on a disposable verification Compose project. Creates unique test
// records and restarts Checkout to check durable order history.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const origin = process.env.PUBLIC_ORIGIN || 'http://localhost:8080';
const id = randomUUID();
function compose(...args) {
  return execFileSync('docker', ['compose', ...args], { encoding: 'utf8' }).trim();
}
async function api(path, method = 'GET', body, headers = {}) {
  const response = await fetch(origin + '/api/v1' + path, { method, headers: { origin, 'content-type': 'application/json', ...headers },
    body: body && JSON.stringify(body) });
  assert.match(response.headers.get('x-request-id') || '', /^[a-f0-9]{32}$/);
  return response;
}
async function json(response, status) {
  const data = await response.json();
  assert.equal(response.status, status, JSON.stringify(data));
  return data;
}
async function wait(check, description) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await check()) return;
    await delay(500);
  }
  throw new Error('Timeout waiting for ' + description);
}
for (const [index,service] of ['auth','product','cart','checkout','inventory'].entries()) {
  const state = compose('exec','-T',service,'node','-e',
    `fetch('http://localhost:${3000+index}/health/ready').then(r=>r.json()).then(x=>console.log(x.status))`);
  assert.equal(state,'ready',service);
}
const credentials = { email: id + '@example.test', password: randomUUID() };
const registration = await api('/auth/register', 'POST', { name: 'Deployment test', ...credentials });
const user = (await json(registration, 201)).user;
assert.match(user.id, /^[a-f0-9-]{36}$/);
const login = await api('/auth/login', 'POST', credentials);
const cookies = Object.fromEntries(login.headers.getSetCookie().map(v => v.split(';')[0].split('=')));
assert.equal((await json(login, 200)).user.id, user.id);
const headers = { cookie: 'fc_access='+cookies.fc_access, 'x-csrf-token':cookies.fc_csrf };
assert.equal((await api('/admin/orders','GET',null,headers)).status,403);
compose('exec','-T','postgres','psql','-U','postgres','-d','flash_auth','-v','ON_ERROR_STOP=1','-c',
  `UPDATE auth.users SET role='ADMIN' WHERE id='${user.id}'`);
const category = await json(await api('/admin/categories','POST',{ name:'Test '+id,slug:id },headers),201);
const item = await json(await api('/admin/products','POST',{ title:'Deployment '+id,categoryId:category.id,price:'25.50' },headers),201);
await wait(async()=> (await api('/admin/inventory/'+item.id,'GET',null,headers)).status===200,'product event');
await json(await api('/admin/inventory/'+item.id,'PATCH',{onHand:3},headers),200);
await json(await api('/cart/items','POST',{productId:item.id,quantity:2},headers),200);
const review = await json(await api('/checkout','GET',null,headers),200);
const order = await json(await api('/checkout','POST',{cartVersion:review.cartVersion,quoteId:review.quoteId},headers),201);
const read = async()=>json(await api('/orders/'+order.id,'GET',null,headers),200);
await wait(async()=> (await read()).state==='AWAITING_PAYMENT','reservation acknowledgement');
assert.equal((await json(await api('/inventory/'+item.id),200)).available,1);
assert.equal((await api('/orders/'+order.id+'/payment/cancel','POST',{},headers)).status,204);
await wait(async()=> (await json(await api('/inventory/'+item.id),200)).available===3,'stock release');
compose('restart','checkout');
await wait(async()=> (await api('/orders/'+order.id,'GET',null,headers)).status===200,'Checkout restart');
assert.equal((await read()).state,'PAYMENT_CANCELLED');
assert.equal(compose('exec','-T','replica','psql','-U','postgres','-d','flash_product','-Atc',
  `SELECT pg_is_in_recovery() AND EXISTS(SELECT 1 FROM product.products WHERE id='${item.id}')`),'t');
console.log('Verified five services, Nginx, roles, catalogue replication, product event, cart, reservation, cancellation and order persistence.');

if (process.env.COMPOSE_SMOKE_TEST_PAYMENT === '1') {
  await json(await api('/cart/items/' + item.id, 'PUT', { quantity: 1 }, headers), 200);
  const quote = await json(await api('/checkout', 'GET', null, headers), 200);
  const paid = await json(await api('/checkout', 'POST', { cartVersion: quote.cartVersion, quoteId: quote.quoteId }, headers), 201);
  const readPaid = async () => json(await api('/orders/' + paid.id, 'GET', null, headers), 200);
  await wait(async () => (await readPaid()).state === 'AWAITING_PAYMENT', 'payment reservation');
  const status = compose('exec', '-T', 'checkout', 'node', '-e', `
    fetch('http://127.0.0.1:3003/internal/orders/' + process.argv[1] + '/payment', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + process.env.PAYMENT_SERVICE_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'PAYMENT_SUCCESS', reference: process.argv[1] })
    }).then(response => console.log(response.status));
  `, paid.id);
  assert.equal(status, '204');
  await wait(async () => (await readPaid()).state === 'COMPLETED', 'payment completion');
  assert.equal((await json(await api('/inventory/' + item.id), 200)).available, 2);
  assert.deepEqual((await json(await api('/cart', 'GET', null, headers), 200)).items, []);
  console.log('Verified test payment, stock commit, cart clearance and completed receipt.');
}
