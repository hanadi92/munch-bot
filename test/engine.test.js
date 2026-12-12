import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OrderEngine, State } from '../src/order/engine.js';
import { CareemToolError } from '../src/careem/mcpClient.js';

function fakeFood({ totals = [10, 10], checkout } = {}) {
  let n = 0;
  const calls = { checkout: 0, cart: 0 };
  return {
    calls,
    async addItem() {
      return { items: [{ uuid: 'a', name: 'Pizza', count: 1 }], total: totals[0] };
    },
    async cart() {
      calls.cart += 1;
      const total = totals[Math.min(n++, totals.length - 1)];
      return { basketId: 1, restaurantName: 'R', items: [{ uuid: 'a', name: 'Pizza', count: 1 }], total, currency: 'JOD', breakdown: [] };
    },
    async checkout() {
      calls.checkout += 1;
      return checkout ? checkout() : { orderId: 1 };
    },
    async clearCart() {},
  };
}

async function ready(engine) {
  const s = engine.start('u');
  s.loc = { lat: 1, lng: 1 };
  await engine.addItem(s, { restaurantId: 5, itemId: 1 });
  await engine.review(s);
  return s;
}

test('two quick presses place one order', async () => {
  const food = fakeFood();
  const engine = new OrderEngine({ food });
  const s = await ready(engine);
  const [a, b] = await Promise.all([engine.place(s), engine.place(s)]);
  assert.deepEqual([a.status, b.status].sort(), ['duplicate', 'placed']);
  assert.equal(food.calls.checkout, 1);
});

test('a changed total needs a new confirmation', async () => {
  const food = fakeFood({ totals: [10, 12] });
  const engine = new OrderEngine({ food });
  const s = await ready(engine);
  const r = await engine.place(s);
  assert.equal(r.status, 'price_changed');
  assert.equal(food.calls.checkout, 0);
  const r2 = await engine.place(s);
  assert.equal(r2.status, 'placed');
  assert.equal(food.calls.checkout, 1);
});

test('no answer from Careem at checkout blocks any retry', async () => {
  const food = fakeFood({
    checkout: () => {
      const e = new CareemToolError('cart_checkout', 'timeout');
      e.uncertain = true;
      throw e;
    },
  });
  const engine = new OrderEngine({ food });
  const s = await ready(engine);
  assert.equal((await engine.place(s)).status, 'uncertain');
  assert.equal(s.state, State.UNCERTAIN);
  assert.equal((await engine.place(s)).status, 'uncertain');
  assert.equal(food.calls.checkout, 1);
  await assert.rejects(engine.addItem(s, { restaurantId: 5, itemId: 1 }), /status/);
});

test('a refused checkout (e.g. card declined) is safe to confirm again', async () => {
  let first = true;
  const food = fakeFood({
    checkout: () => {
      if (first) {
        first = false;
        throw new CareemToolError('cart_checkout', 'unexpected response status 402');
      }
      return { orderId: 2 };
    },
  });
  const engine = new OrderEngine({ food });
  const s = await ready(engine);
  const r = await engine.place(s);
  assert.equal(r.status, 'failed');
  assert.match(r.message, /declined/);
  assert.equal((await engine.place(s)).status, 'price_changed', 'must review again first');
  assert.equal((await engine.place(s)).status, 'placed');
});

test('items from a second restaurant are refused', async () => {
  const engine = new OrderEngine({ food: fakeFood() });
  const s = await ready(engine);
  s.restaurantName = 'Pizza Piazza';
  await assert.rejects(engine.addItem(s, { restaurantId: 6, itemId: 9 }), /Pizza Piazza/);
});
