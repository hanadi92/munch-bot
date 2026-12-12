// A small stand-in for Careem MCP, for local demos and tests. It answers the restaurant tools this bot
// uses, with the same tool names, argument names and response shapes as Careem's documented sandbox,
// and keeps a real in-memory basket so a full order can be built and "placed". It never contacts Careem.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const CURRENCY = { code: 'JOD', label: 'JOD', decimals: 2, cents_100: 100 };
const DELIVERY_FEE = 1.0;
const SERVICE_FEE = 0.25;

function world() {
  const opt = (groupId, optionId, name, price) => ({ catalog_option_id: `${groupId}::${optionId}`, group_id: groupId, option_id: optionId, name, price, is_active: true });
  return {
    bookmarks: [
      { id: 'LOC-1b6f6a0e-0000-4000-8000-000000050001', bookmark_id: '50001', title: 'Home', subTitle: 'Abdoun, Amman', latitude: 31.9454, longitude: 35.8811, location_tag: 'home' },
      { id: 'LOC-1b6f6a0e-0000-4000-8000-000000050002', bookmark_id: '50002', title: 'Work', subTitle: 'King Hussein Business Park, Amman', latitude: 31.9845, longitude: 35.8623, location_tag: 'work' },
    ],
    restaurants: {
      30103: {
        id: 30103, name: 'Pizza Piazza', open: true, eta: 25, range: '20 - 30', rating: 4.6,
        menu: [
          { category: 'Pizzas', id: 700301, name: 'Margherita Pizza', price: 6.5, groups: [
            { group_id: 83011, name: 'Size', min: 1, max: 1, options: [opt(83011, 830111, 'Medium', 0), opt(83011, 830112, 'Large', 2)] },
            { group_id: 83012, name: 'Crust', min: 1, max: 1, options: [opt(83012, 830121, 'Classic', 0), opt(83012, 830122, 'Thin', 0)] },
          ] },
          { category: 'Pizzas', id: 700302, name: 'Pepperoni Pizza', price: 7.75, groups: [
            { group_id: 83021, name: 'Size', min: 1, max: 1, options: [opt(83021, 830211, 'Medium', 0), opt(83021, 830212, 'Large', 2)] },
            { group_id: 83022, name: 'Extra toppings', min: 0, max: 3, options: [opt(83022, 830221, 'Extra cheese', 0.75), opt(83022, 830222, 'Jalapeños', 0.5), opt(83022, 830223, 'Olives', 0.5)] },
          ] },
          { category: 'Sides', id: 700303, name: 'Garlic Bread', price: 2.25, groups: [] },
          { category: 'Drinks', id: 700304, name: 'Cola', price: 1.0, groups: [] },
        ],
      },
      30101: {
        id: 30101, name: 'Shawarma Station', open: true, eta: 20, range: '15 - 25', rating: 4.4,
        menu: [
          { category: 'Wraps', id: 700101, name: 'Chicken Shawarma Wrap', price: 2.5, groups: [
            { group_id: 81011, name: 'Size', min: 1, max: 1, options: [opt(81011, 810111, 'Regular', 0), opt(81011, 810112, 'Super', 1)] },
          ] },
          { category: 'Plates', id: 700102, name: 'Falafel Plate', price: 3.0, groups: [] },
          { category: 'Pizzas', id: 700105, name: 'Za\'atar Manakish Pizza', price: 1.5, groups: [] },
        ],
      },
      30102: {
        id: 30102, name: 'Sakura Sushi Lab', open: false, eta: 40, range: '35 - 45', rating: 4.8,
        menu: [{ category: 'Rolls', id: 700201, name: 'Salmon Avocado Roll', price: 8.0, groups: [] }],
      },
    },
    baskets: {}, // merchantId -> { id, items: [] }
    orders: [],
    nextBasketId: 6000001,
    nextOrderId: 9001,
  };
}

const price = (v) => ({ original: v, discount: 0, discount_percentage: 0, total: v });

export function createCareemMock({ requireToken = null } = {}) {
  const w = world();

  const restaurantSummary = (r, items) => ({
    id: r.id,
    name: r.name,
    availability_details: { is_available: r.open, title: r.open ? 'Open' : 'Closed now', subtitle: '' },
    delivery: { average: r.eta, range: r.range, unit: 'mins' },
    rating: { average: r.rating, count: 120 },
    currency: CURRENCY,
    items: items.map((i) => ({ id: i.id, name: i.name, description: '', active: true, price: price(i.price) })),
  });

  const findItem = (r, itemId) => r?.menu.find((i) => i.id === Number(itemId));
  const lineTotal = (r, line) => {
    const item = findItem(r, line.itemId);
    const extras = line.options.reduce((sum, id) => {
      for (const g of item.groups) for (const o of g.options) if (o.catalog_option_id === id) return sum + o.price;
      return sum;
    }, 0);
    return Math.round((item.price + extras) * line.count * 100) / 100;
  };
  const basketOut = (merchantId) => {
    const r = w.restaurants[merchantId];
    const b = w.baskets[merchantId];
    if (!b) return { page: 'basket', basket: null, merchant: null, error: 'basket not found' };
    const items = b.items.map((line) => {
      const item = findItem(r, line.itemId);
      return {
        item_uuid: line.uuid,
        catalog_item_id: String(line.itemId),
        count: line.count,
        careem_user_id: 900000001,
        title_localized: item.name,
        price: { discount: 0, original: lineTotal(r, line), total: lineTotal(r, line) },
        options: line.options.map((id) => {
          const o = item.groups.flatMap((g) => g.options).find((x) => x.catalog_option_id === id);
          return { option_uuid: randomUUID(), catalog_option_id: id, count: line.count, count_per_item: 1, name: o?.name, price: price(o?.price ?? 0) };
        }),
      };
    });
    const subtotal = Math.round(items.reduce((s, i) => s + i.price.total, 0) * 100) / 100;
    const total = items.length ? Math.round((subtotal + DELIVERY_FEE + SERVICE_FEE) * 100) / 100 : 0;
    return {
      page: 'basket',
      basket: { id: b.id, merchant_id: r.id, domain: 'food', state: 1, total_count: items.length, count: items.length, version: 1, items, missing_items: null, price: { net_total: subtotal, original: subtotal }, currency: CURRENCY },
      merchant: { id: r.id, name: r.name, eta_in_minutes: r.eta },
      price: {
        breakdown: [
          { label: { title: 'Subtotal' }, value: [{ price: subtotal }] },
          { label: { title: 'Delivery fee' }, value: [{ price: DELIVERY_FEE }] },
          { label: { title: 'Service fee' }, value: [{ price: SERVICE_FEE }] },
          { label: { title: 'Total' }, value: [{ price: total }] },
        ],
        price: { title: 'Total', total, description: '' },
        total_saving: 0,
        fees: [{ type: 'delivery_fee', value: DELIVERY_FEE }, { type: 'service_fee', value: SERVICE_FEE }],
      },
      payment_method: { type: 'card', id: 0 },
    };
  };
  const needCoords = (a) => {
    if (typeof a.latitude !== 'number' || typeof a.longitude !== 'number') throw new Error('validating "arguments": latitude and longitude are required');
    if (a.latitude === 0 && a.longitude !== 0) return { error: 'location is outside the service area' };
    return null;
  };
  const requireFood = (a) => {
    if (a.domain && a.domain !== 'food') return { error: `basket domain mismatch: ${a.domain}` };
    return null;
  };

  const tools = {
    user_info: () => ({ user_info: { name: 'Sandbox User', given_name: 'Sandbox', currency: 'JOD', locale: 'en' }, saved_bookmarks: w.bookmarks, suggestions: [] }),
    food_dish_search: (a) => {
      const bad = needCoords(a);
      if (bad) return bad;
      const q = String(a.query || '').toLowerCase();
      const restaurants = Object.values(w.restaurants)
        .map((r) => {
          const matchName = r.name.toLowerCase().includes(q);
          const items = r.menu.filter((i) => matchName || i.name.toLowerCase().includes(q) || i.category.toLowerCase().includes(q.replace(/s$/, '')));
          return items.length ? restaurantSummary(r, items.slice(0, a.items_limit || 5)) : null;
        })
        .filter(Boolean);
      return { page: 'dish_search', restaurants };
    },
    food_merchant_search: (a) => {
      const bad = needCoords(a);
      if (bad) return bad;
      const q = String(a.query || '').toLowerCase();
      return { page: 'merchant_search', restaurants: Object.values(w.restaurants).filter((r) => r.name.toLowerCase().includes(q)).map((r) => restaurantSummary(r, [])) };
    },
    food_get_restaurant_menu: (a) => {
      const r = w.restaurants[a.restaurant_id];
      if (!r) return { page: 'menu', restaurant: null, error: 'restaurant not found' };
      const cats = [...new Set(r.menu.map((i) => i.category))];
      return {
        page: 'menu',
        restaurant: {
          id: r.id,
          name: { value: r.name, localized_value: r.name },
          availability_details: { is_available: r.open, title: r.open ? 'Open' : 'Closed now' },
          currency: CURRENCY,
          menu: {
            id: 1, active: true, currency: CURRENCY,
            groups: cats.map((c, idx) => ({
              id: idx + 1, name: c, active: true,
              items: r.menu.filter((i) => i.category === c).map((i) => ({
                id: i.id, item: i.name, active: true, price: price(i.price),
                groups: i.groups.map((g) => ({ id: g.group_id, name: g.name, min: g.min, max: g.max, multi_select: g.max > 1, options: g.options.map((o) => ({ id: o.option_id, item: o.name, is_active: true, price: price(o.price) })) })),
              })),
            })),
          },
        },
      };
    },
    food_get_item_options: (a) => {
      const r = w.restaurants[a.restaurant_id];
      const item = findItem(r, a.item_id);
      if (!item) return { page: 'item_options', error: 'item not found' };
      return {
        page: 'item_options',
        item_id: item.id,
        item_name: item.name,
        currency: CURRENCY,
        has_required_options: item.groups.some((g) => g.min > 0),
        option_groups: item.groups.length ? item.groups.map((g) => ({ group_id: g.group_id, name: g.name, required: g.min > 0, min: g.min, max: g.max, multi_select: g.max > 1, options: g.options })) : null,
      };
    },
    cart_add_item: (a) => {
      const bad = needCoords(a) || requireFood(a);
      if (bad) return bad;
      const r = w.restaurants[a.merchant_id];
      if (!r) return { page: 'basket', basket: null, error: 'merchant not found' };
      if (!r.open) return { page: 'basket', basket: null, error: 'merchant is closed' };
      const item = findItem(r, a.catalog_item_id);
      if (!item) return { page: 'basket', basket: null, error: 'item not found' };
      const options = (a.options || []).map((o) => o.catalog_option_id);
      for (const g of item.groups) {
        const picked = options.filter((id) => id.startsWith(`${g.group_id}::`)).length;
        if (picked < g.min || picked > g.max) return { page: 'basket', basket: null, error: `option group "${g.name}" needs between ${g.min} and ${g.max} choices` };
      }
      const b = (w.baskets[r.id] ||= { id: w.nextBasketId++, items: [] });
      if (a.count > 0) b.items.push({ uuid: randomUUID(), itemId: item.id, count: a.count, options });
      return basketOut(r.id);
    },
    cart_delete_items: (a) => {
      const b = w.baskets[a.merchant_id];
      if (!b) return { page: 'basket', basket: null, error: 'basket not found' };
      const ids = String(a.item_uuids || '').split(',').map((s) => s.trim());
      b.items = b.items.filter((i) => !ids.includes(i.uuid));
      return basketOut(a.merchant_id);
    },
    cart_delete_basket: (a) => {
      delete w.baskets[a.merchant_id];
      return { page: 'basket', deleted: true };
    },
    cart_get_basket: (a) => basketOut(a.merchant_id),
    cart_get_basket_price: (a) => basketOut(a.merchant_id),
    cart_checkout: (a) => {
      const bad = needCoords(a) || requireFood(a);
      if (bad) return bad;
      const entry = Object.entries(w.baskets).find(([, b]) => b.id === a.basket_id);
      if (!entry) return { page: 'checkout', checkout: null, error: 'basket not found' };
      const [merchantId] = entry;
      const current = basketOut(merchantId);
      if (Math.abs(current.price.price.total - a.total_price) > 0.001) return { page: 'checkout', checkout: null, payment_type: 'card', error: 'unexpected response status 409' };
      const orderId = w.nextOrderId++;
      const r = w.restaurants[merchantId];
      w.orders.push({ orderId, merchant: r.name, total: current.price.price.total, items: current.basket.items, eta: r.eta, placedAt: Date.now() });
      delete w.baskets[merchantId];
      return {
        page: 'checkout',
        checkout: { masterInvoiceReference: `INV-${orderId}`, childInvoices: [{ serviceProvider: 'food', clientServiceReference: String(orderId), invoiceReference: `INV-${orderId}`, serviceReferenceId: orderId }] },
        payment_type: 'card',
        amount: a.total_price,
        currency: 'JOD',
      };
    },
    get_activities: (a) => ({
      page: 'activities',
      ongoing_activities: a.activity_status && a.activity_status !== 'ongoing' ? [] : w.orders.map((o) => ({ id: `act-${o.orderId}`, type: 'food', reference_id: String(o.orderId), status: 'ongoing', data: { merchant_name: o.merchant, status: 'PREPARING' }, pricing: { currency: 'JOD', total_price: o.total.toFixed(2) } })),
      past_activities: [],
      upcoming_activities: [],
      paging: { has_next: false, next_cursor: '' },
    }),
    track_activity: (a) => {
      const o = w.orders.find((x) => String(x.orderId) === String(a.reference_id));
      if (!o) return { page: 'track', error: 'activity not found' };
      const mins = Math.max(1, o.eta - Math.floor((Date.now() - o.placedAt) / 60000));
      return {
        page: 'track', reference_id: String(o.orderId), activity_type: 'food', status: 'PREPARING', service_specific_status: 'RESTAURANT_PREPARING',
        current_eta_minutes: mins, initial_eta_minutes: o.eta, merchant_name: o.merchant, order_total: o.total, currency: 'JOD',
        items: o.items.map((i) => ({ name: i.title_localized, quantity: i.count })),
      };
    },
  };

  const calls = [];
  const failures = new Map(); // tool -> [{ text, mode }]

  function mcpServer() {
    const server = new Server({ name: 'careem-mcp-mock', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: Object.keys(tools).map((name) => ({ name, description: `mock ${name}`, inputSchema: { type: 'object' } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name, arguments: args = {} } = req.params;
      calls.push({ name, args });
      const queued = failures.get(name);
      if (queued?.length) {
        const f = queued.shift();
        if (f.mode === 'payload') return { content: [{ type: 'text', text: JSON.stringify({ error: f.text }) }], structuredContent: { error: f.text }, isError: false };
        return { isError: true, content: [{ type: 'text', text: f.text }] };
      }
      const fn = tools[name];
      if (!fn) return { isError: true, content: [{ type: 'text', text: `unknown tool "${name}"` }] };
      try {
        const out = fn(args);
        return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: false };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err.message }] };
      }
    });
    return server;
  }

  const http_ = http.createServer(async (req, res) => {
    if (!req.url.startsWith('/mcp')) {
      res.writeHead(404).end();
      return;
    }
    if (requireToken && req.headers.authorization !== `Bearer ${requireToken}`) {
      // Careem's server reports auth failures as tool errors; a plain 401 is closer to a gateway rejection.
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'missing Authorization header' }));
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const server = mcpServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
    });
  });

  return {
    world: w,
    calls,
    /** Makes the next `times` calls to a tool fail with this text (mode 'isError' or 'payload'). */
    failNext(tool, text, { times = 1, mode = 'isError' } = {}) {
      const q = failures.get(tool) || [];
      for (let i = 0; i < times; i++) q.push({ text, mode });
      failures.set(tool, q);
    },
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve) => http_.listen(port, host, () => resolve(`http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${http_.address().port}/mcp`)));
    },
    close() {
      return new Promise((resolve) => http_.close(() => resolve()));
    },
  };
}
