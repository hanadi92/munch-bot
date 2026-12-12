import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { customIds, fakeInteraction, plain, sandboxApp, selectOptions } from './helpers.js';

test('text order: search, customise, review, place once, status', async () => {
  const t = await sandboxApp();
  try {
    const { text } = t.app;

    // /order pepperoni → private reply, user has two saved addresses so they pick one first
    const cmd = fakeInteraction({ command: 'order', options: { what: 'pepperoni' } });
    await text.order(cmd);
    assert.equal(cmd.log[0].type, 'deferReply');
    assert.equal(cmd.log[0].payload.flags, MessageFlags.Ephemeral);
    let opts = selectOptions(cmd.last());
    assert.deepEqual(opts.map((o) => o.label), ['Home', 'Work']);

    const click = (customId, values) => {
      const i = fakeInteraction({ customId, values });
      return text.component(i).then(() => i);
    };

    let i = await click(customIds(cmd.last())[0], ['0']);
    opts = selectOptions(i.last());
    assert.ok(opts.some((o) => o.label.startsWith('Pepperoni Pizza')), 'pepperoni found');
    assert.ok(!opts.some((o) => o.description?.includes('Sakura')), 'closed restaurant hidden');
    const pepperoni = opts.find((o) => o.label.startsWith('Pepperoni Pizza'));

    // pick the dish → required Size group
    i = await click(customIds(i.last())[0], [pepperoni.value]);
    assert.match(plain(i.last()).content, /Size/);
    const sizeOpts = selectOptions(i.last());
    const large = sizeOpts.find((o) => o.label.startsWith('Large'));
    i = await click(customIds(i.last())[0], [large.value]);

    // optional toppings → "No thanks"
    assert.match(plain(i.last()).content, /Extra toppings/);
    const skip = customIds(i.last()).find((id) => id.startsWith('o|optskip'));
    i = await click(skip);

    // review: 7.75 + 2 (large) + 1 delivery + 0.25 service = 11.00
    let review = plain(i.last());
    assert.equal(review.embeds[0].title, 'Your order from Pizza Piazza');
    const placeBtn = review.components[0].components[0];
    assert.equal(placeBtn.label, 'Place order · JOD 11.00');

    // add a garlic bread from the menu
    i = await click(customIds(i.last()).find((id) => id.startsWith('o|more')));
    const garlic = selectOptions(i.last()).find((o) => o.label.startsWith('Garlic Bread'));
    i = await click(customIds(i.last())[0], [garlic.value]);
    review = plain(i.last());
    assert.equal(review.components[0].components[0].label, 'Place order · JOD 13.25');

    // someone else cannot press the button
    const stranger = fakeInteraction({ userId: 'u2', customId: review.components[0].components[0].custom_id });
    await text.component(stranger);
    assert.match(stranger.last().content, /belongs to someone else/);
    assert.equal(t.mock.calls.filter((c) => c.name === 'cart_checkout').length, 0);

    // place order; a second press does not place a second order
    const placeId = review.components[0].components[0].custom_id;
    i = await click(placeId);
    const placed = plain(i.last());
    assert.equal(placed.embeds[0].title, 'Order placed');
    assert.match(placed.embeds[0].description, /Order number: \*\*9001\*\*/);
    const again = await click(placeId);
    assert.match(plain(again.last()).content, /expired|already/i);
    assert.equal(t.mock.calls.filter((c) => c.name === 'cart_checkout').length, 1);
    const checkout = t.mock.calls.find((c) => c.name === 'cart_checkout');
    assert.equal(checkout.args.total_price, 13.25);
    assert.equal(checkout.args.domain, 'food');
    assert.match(checkout.args.location_identifier, /^LOC-/);

    // /status shows it
    const st = fakeInteraction({ command: 'status' });
    await text.status(st);
    const status = plain(st.last());
    assert.match(status.embeds[0].fields[0].name, /Pizza Piazza · #9001/);
  } finally {
    await t.close();
  }
});

test('cancel empties the basket and nothing is charged', async () => {
  const t = await sandboxApp();
  try {
    const { text } = t.app;
    const cmd = fakeInteraction({ command: 'order', options: { what: 'falafel' } });
    await text.order(cmd);
    let i = fakeInteraction({ customId: customIds(cmd.last())[0], values: ['0'] });
    await text.component(i);
    const dish = selectOptions(i.last())[0];
    const pick = fakeInteraction({ customId: customIds(i.last())[0], values: [dish.value] });
    await text.component(pick);
    assert.match(plain(pick.last()).components[0].components[0].label, /Place order · JOD 4\.25/);
    const cancel = fakeInteraction({ customId: customIds(pick.last()).find((id) => id.startsWith('o|cancel')) });
    await text.component(cancel);
    assert.match(cancel.last().content, /cancelled/);
    assert.equal(Object.keys(t.mock.world.baskets).length, 0);
  } finally {
    await t.close();
  }
});

test('nothing found gives a clear message', async () => {
  const t = await sandboxApp();
  try {
    const cmd = fakeInteraction({ command: 'order', options: { what: 'tacos' } });
    await t.app.text.order(cmd);
    const i = fakeInteraction({ customId: customIds(cmd.last())[0], values: ['1'] });
    await t.app.text.component(i);
    assert.match(i.last().content, /No open restaurants near you have “tacos”/);
  } finally {
    await t.close();
  }
});
