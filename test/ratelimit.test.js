import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Cooldown, RateLimitedError, RateLimiter, TokenBucket, TtlCache, isRateLimitError, retryAfterFrom } from '../src/careem/limiter.js';
import { CareemMcp } from '../src/careem/mcpClient.js';
import { FoodService } from '../src/careem/food.js';
import { OrderEngine, State } from '../src/order/engine.js';
import { createCareemMock } from '../src/mock/careemMock.js';
import { customIds, fakeInteraction, plain, sandboxApp, selectOptions } from './helpers.js';

/** A clock that only moves when told to, and a sleep that moves it. */
function fakeClock() {
  let t = 1_000_000;
  const slept = [];
  return {
    now: () => t,
    advance: (ms) => (t += ms),
    slept,
    sleep: async (ms) => {
      slept.push(ms);
      t += ms;
    },
  };
}

const limits = (over = {}) => ({ userPerMinute: 20, globalPerMinute: 200, concurrency: 10, maxWaitMs: 5000, ...over });

test('token bucket: a burst up to the limit, then one more per refill interval', () => {
  const c = fakeClock();
  const b = new TokenBucket(6, c.now); // 6 a minute = one every 10 s
  for (let i = 0; i < 6; i++) assert.equal(b.take(), 0);
  assert.equal(b.take(), 10_000);
  c.advance(10_000);
  assert.equal(b.take(), 0);
});

test('per-user limit: waits a short while, then refuses with a retry time; other users are unaffected', async () => {
  const c = fakeClock();
  const rl = new RateLimiter(limits({ userPerMinute: 3, maxWaitMs: 0 }), c);
  for (let i = 0; i < 3; i++) await rl.run('a', async () => 'ok');
  await assert.rejects(rl.run('a', async () => 'ok'), (e) => e instanceof RateLimitedError && e.retryAfterMs === 20_000 && /going a bit fast/.test(e.message));
  assert.equal(await rl.run('b', async () => 'ok'), 'ok');

  const patient = new RateLimiter(limits({ userPerMinute: 60, maxWaitMs: 5000 }), c);
  for (let i = 0; i < 60; i++) await patient.run('a', async () => 1);
  await patient.run('a', async () => 1); // waits 1 s for the next token instead of refusing
  assert.deepEqual(c.slept, [1000]);
});

test('bot-wide limit applies across users', async () => {
  const c = fakeClock();
  const rl = new RateLimiter(limits({ userPerMinute: 100, globalPerMinute: 2, maxWaitMs: 0 }), c);
  await rl.run('a', async () => 1);
  await rl.run('b', async () => 1);
  await assert.rejects(rl.run('c', async () => 1), /Munch is busy/);
});

test('no more than N Careem requests run at once', async () => {
  const rl = new RateLimiter(limits({ concurrency: 2 }));
  let running = 0;
  let peak = 0;
  const job = () =>
    rl.run('u' + Math.random(), async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 15));
      running -= 1;
    });
  await Promise.all([job(), job(), job(), job(), job()]);
  assert.equal(peak, 2);
});

test('cache keeps answers for its TTL, with a size cap', () => {
  const c = fakeClock();
  const cache = new TtlCache({ ttlMs: 1000, maxEntries: 2, now: c.now });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('c', 3);
  assert.equal(cache.get('a'), undefined, 'oldest dropped');
  assert.equal(cache.get('c'), 3);
  c.advance(1001);
  assert.equal(cache.get('c'), undefined, 'expired');
});

test('cooldown between commands', () => {
  const c = fakeClock();
  const cd = new Cooldown({ ms: 5000, now: c.now });
  assert.equal(cd.hit('order:u'), 0);
  c.advance(2000);
  assert.equal(cd.hit('order:u'), 3000);
  assert.equal(cd.hit('order:other'), 0);
  c.advance(3000);
  assert.equal(cd.hit('order:u'), 0);
});

test('rate-limit errors are recognised, with Retry-After hints', () => {
  assert.ok(isRateLimitError('unexpected response status 429'));
  assert.ok(isRateLimitError('Too Many Requests'));
  assert.ok(!isRateLimitError('unexpected response status 409'));
  assert.equal(retryAfterFrom('429: retry after 3 s', 2000), 3000);
  assert.equal(retryAfterFrom('Retry-After: 1500ms', 2000), 1500);
  assert.equal(retryAfterFrom('429', 2000), 2000);
});

async function mcpSetup(over = {}) {
  const mock = createCareemMock();
  const url = await mock.listen();
  const c = fakeClock();
  const cache = new TtlCache({ ttlMs: 60_000, now: c.now });
  const mcp = new CareemMcp({
    url,
    auth: { getAccessToken: async () => 'sandbox' },
    limiter: new RateLimiter(limits(over), c),
    cache,
    backoff: { defaultRetryMs: 2000, maxRetryMs: 10_000 },
    sleep: c.sleep,
  });
  const food = new FoodService(mcp);
  const loc = (await food.addresses('u'))[0];
  return { mock, mcp, food, loc, c, cache, close: async () => (await mcp.closeAll(), await mock.close()) };
}

test('menus and searches are cached; carts and prices never are', async () => {
  const t = await mcpSetup();
  try {
    const count = (name) => t.mock.calls.filter((x) => x.name === name).length;
    await t.food.menu('u', t.loc, 30103);
    await t.food.menu('u', t.loc, 30103);
    assert.equal(count('food_get_restaurant_menu'), 1);
    await t.food.searchDishes('u', t.loc, 'pizza');
    await t.food.searchDishes('u', t.loc, 'pizza');
    assert.equal(count('food_dish_search'), 1);
    await t.food.menu('someone-else', t.loc, 30103);
    assert.equal(count('food_get_restaurant_menu'), 2, 'cached per user');

    await t.food.addItem('u', t.loc, 30101, 700102);
    await t.food.cart('u', t.loc, 30101);
    await t.food.cart('u', t.loc, 30101);
    assert.equal(count('cart_get_basket_price'), 2);

    t.mcp.forget('u');
    await t.food.menu('u', t.loc, 30103);
    assert.equal(count('food_get_restaurant_menu'), 3, 'forget clears the cache');
  } finally {
    await t.close();
  }
});

test('Careem "too many requests" on a read: waits as asked, tries once more', async () => {
  const t = await mcpSetup();
  try {
    t.mock.failNext('food_dish_search', 'unexpected response status 429: too many requests, retry after 3 s');
    const rs = await t.food.searchDishes('u', t.loc, 'pizza');
    assert.ok(rs.length > 0);
    assert.deepEqual(t.c.slept, [3000]);

    t.mock.failNext('food_merchant_search', 'unexpected response status 429', { times: 2, mode: 'payload' });
    await assert.rejects(t.food.searchRestaurants('u', t.loc, 'pizza'), (e) => e instanceof RateLimitedError && /Careem is busy/.test(e.message));
  } finally {
    await t.close();
  }
});

test('Careem "too many requests" at checkout: not retried, nothing ordered, the next tap works', async () => {
  const t = await mcpSetup();
  try {
    const engine = new OrderEngine({ food: t.food });
    const s = engine.start('u');
    s.loc = t.loc;
    await engine.addItem(s, { restaurantId: 30101, itemId: 700102 });
    await engine.review(s);
    t.mock.failNext('cart_checkout', 'unexpected response status 429: too many requests');
    const r = await engine.place(s);
    assert.equal(r.status, 'failed');
    assert.match(r.message, /Nothing was ordered/);
    assert.equal(s.state, State.BUILDING, 'not marked uncertain: Careem turned it away');
    assert.equal(t.mock.calls.filter((x) => x.name === 'cart_checkout').length, 1, 'no automatic retry');
    assert.equal(t.mock.world.orders.length, 0);

    const again = await engine.place(s);
    assert.equal(again.status, 'placed');
    assert.equal(t.mock.world.orders.length, 1);
  } finally {
    await t.close();
  }
});

test('/order: a cooldown between commands, and a friendly message when someone is too fast', async () => {
  const t = await sandboxApp({ rateLimit: { orderCooldownMs: 5000, userPerMinute: 4, maxWaitMs: 0 } });
  try {
    const first = fakeInteraction({ command: 'order', options: { what: 'pizza' } });
    await t.app.text.order(first);
    const second = fakeInteraction({ command: 'order', options: { what: 'pizza' } });
    await t.app.text.order(second);
    assert.match(second.last().content, /Easy there! Try \/order again in \d s/);

    // Address (1) + search (2) are used; menu clicks soon run out of this user's 4-a-minute budget.
    let i = fakeInteraction({ customId: customIds(first.last())[0], values: ['0'] });
    await t.app.text.component(i);
    const dish = selectOptions(i.last()).find((o) => o.label.startsWith('Garlic Bread'));
    const pick = fakeInteraction({ customId: customIds(i.last())[0], values: [dish.value] });
    await t.app.text.component(pick); // options (3) + add (4)
    const content = plain(pick.last()).content;
    assert.match(content, /going a bit fast\. Try again in \d+ s/);
  } finally {
    await t.close();
  }
});
