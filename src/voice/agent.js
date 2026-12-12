// The spoken ordering conversation. Claude decides which Careem tools to call; the agent can build the
// basket but can never place the order: it can only put the summary on screen for the user to tap.

const SYSTEM = `You are a friendly food-ordering assistant inside a Discord voice call. You take one person's restaurant order on Careem while their friends keep chatting.

How to talk:
- Replies are spoken aloud. Keep each reply to one or two short sentences. No lists, no markdown, no emojis.
- Answer in the language the user speaks (Arabic or English). Read prices as plain numbers with the currency.
- Never say the delivery address, payment card or any personal details aloud.
- Offer at most three choices at a time.

How to order:
- Use search_dishes to find what they ask for. Prefer restaurants that are open. If they name a restaurant, search for it.
- Before add_to_order, call get_item_options when an item may have choices (size, crust, toppings) and ask about required choices only. Pass option ids exactly as returned.
- Read back each item you add with its price.
- All items must come from one restaurant. If they want another restaurant, say they need to finish or cancel this order first.
- When they say they are done, call show_checkout. Then tell them the summary is on their screen and they must tap Place order. You cannot place the order yourself, and you never claim it is placed.
- If they want to stop, call cancel_order.
- If a tool returns an error, explain it briefly and offer the next step. Never invent restaurants, items or prices.`;

const TOOLS = [
  {
    name: 'search_dishes',
    description: 'Search nearby restaurants for a dish, cuisine or restaurant name. Returns open restaurants with matching items and prices.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  {
    name: 'get_menu',
    description: 'Full menu of one restaurant.',
    parameters: { type: 'object', properties: { restaurant_id: { type: 'integer' } }, required: ['restaurant_id'] },
  },
  {
    name: 'get_item_options',
    description: 'Choice groups for an item (size, crust, toppings). Required groups must be answered before adding.',
    parameters: {
      type: 'object',
      properties: { restaurant_id: { type: 'integer' }, item_id: { type: 'integer' } },
      required: ['restaurant_id', 'item_id'],
    },
  },
  {
    name: 'add_to_order',
    description: 'Add an item to the order. Returns the updated order.',
    parameters: {
      type: 'object',
      properties: {
        restaurant_id: { type: 'integer' },
        item_id: { type: 'integer' },
        quantity: { type: 'integer', minimum: 1, maximum: 20 },
        option_ids: { type: 'array', items: { type: 'string' }, description: 'catalog option ids from get_item_options' },
      },
      required: ['restaurant_id', 'item_id'],
    },
  },
  {
    name: 'remove_from_order',
    description: 'Remove an item from the order by its name.',
    parameters: { type: 'object', properties: { item_name: { type: 'string' } }, required: ['item_name'] },
  },
  { name: 'view_order', description: 'Current order with live total.', parameters: { type: 'object', properties: {} } },
  {
    name: 'show_checkout',
    description: "Put the final order summary with a Place order button on the user's screen. Only the user can place the order.",
    parameters: { type: 'object', properties: {} },
  },
  { name: 'cancel_order', description: 'Cancel the order and empty the basket.', parameters: { type: 'object', properties: {} } },
];

const MAX_STEPS = 8;
const MAX_HISTORY = 30;

export class OrderAgent {
  /**
   * @param {object} deps
   * @param {{ chat: Function }} deps.llm AI model provider (src/ai/llm.js)
   * @param {import('../order/engine.js').OrderEngine} deps.engine
   * @param {import('../careem/food.js').FoodService} deps.food
   * @param {object} deps.session order session from the engine
   * @param {(cart: object) => Promise<void>} deps.onCheckout shows the summary with the Place order button
   * @param {() => Promise<void>} [deps.onCancel]
   */
  constructor({ llm, engine, food, session, onCheckout, onCancel }) {
    Object.assign(this, { llm, engine, food, session, onCheckout, onCancel });
    this.messages = [];
    this.done = false;
  }

  /** Handles one transcribed utterance and returns the text to speak. */
  async handle(userText) {
    this.messages.push({ role: 'user', text: userText });
    for (let step = 0; step < MAX_STEPS; step++) {
      const res = await this.llm.chat({ system: SYSTEM, messages: this.messages, tools: TOOLS });
      this.messages.push({ role: 'assistant', text: res.text || '', toolCalls: res.toolCalls || [] });
      if (!res.toolCalls?.length) {
        this.trim();
        return res.text || 'Sorry, could you say that again?';
      }
      const results = [];
      for (const call of res.toolCalls) {
        let output;
        let isError = false;
        try {
          output = await this.runTool(call.name, call.input || {});
        } catch (err) {
          output = { error: err.message };
          isError = true;
        }
        results.push({ id: call.id, name: call.name, content: JSON.stringify(output).slice(0, 12000), isError });
      }
      this.messages.push({ role: 'tool', results });
    }
    this.trim();
    return 'Sorry, that took too long. What would you like to do?';
  }

  trim() {
    // Keep the conversation short, cutting only before a plain user turn so tool calls stay paired.
    while (this.messages.length > MAX_HISTORY) {
      const idx = this.messages.findIndex((m, i) => i > 0 && m.role === 'user');
      if (idx <= 0) break;
      this.messages.splice(0, idx);
    }
  }

  async runTool(name, input) {
    const s = this.session;
    switch (name) {
      case 'search_dishes': {
        const rs = await this.food.searchDishes(s.userId, s.loc, String(input.query || ''), { limit: 6, itemsPerRestaurant: 4 });
        s.results = rs;
        return rs
          .filter((r) => r.available)
          .slice(0, 5)
          .map((r) => ({
            restaurant_id: r.restaurantId,
            restaurant: r.restaurantName,
            eta_minutes: r.eta,
            rating: r.rating,
            currency: r.currency,
            items: r.items.slice(0, 4).map((i) => ({ item_id: i.id, name: i.name, price: i.price })),
          }));
      }
      case 'get_menu': {
        const m = await this.food.menu(s.userId, s.loc, Number(input.restaurant_id));
        return {
          restaurant: m.restaurantName,
          open: m.available,
          currency: m.currency,
          items: m.items.slice(0, 60).map((i) => ({ item_id: i.id, name: i.name, price: i.price, category: i.category, has_choices: i.hasOptions })),
        };
      }
      case 'get_item_options': {
        const o = await this.food.itemOptions(s.userId, s.loc, Number(input.restaurant_id), Number(input.item_id));
        return {
          item: o.itemName,
          groups: o.groups.map((g) => ({ name: g.name, required: g.required, choose_min: g.min, choose_max: g.max, options: g.options.map((x) => ({ option_id: x.id, name: x.name, extra_price: x.price })) })),
        };
      }
      case 'add_to_order': {
        const cart = await this.engine.addItem(s, {
          restaurantId: Number(input.restaurant_id),
          itemId: Number(input.item_id),
          count: Math.max(1, Math.min(20, Number(input.quantity) || 1)),
          optionIds: Array.isArray(input.option_ids) ? input.option_ids.map(String) : [],
        });
        if (!s.restaurantName) s.restaurantName = s.results.find((r) => r.restaurantId === Number(input.restaurant_id))?.restaurantName;
        return summarize(await this.engine.review(s).catch(() => cart));
      }
      case 'remove_from_order': {
        const cart = await this.engine.review(s);
        const target = String(input.item_name || '').toLowerCase();
        const item = cart.items.find((i) => i.name.toLowerCase().includes(target)) || cart.items.find((i) => target.includes(i.name.toLowerCase()));
        if (!item) return { error: `No item matching "${input.item_name}" in the order.`, order: summarize(cart) };
        await this.engine.removeItem(s, item.uuid);
        return summarize(await this.engine.review(s));
      }
      case 'view_order':
        if (!s.restaurantId) return { items: [], note: 'The order is empty.' };
        return summarize(await this.engine.review(s));
      case 'show_checkout': {
        if (!s.restaurantId) return { error: 'The order is empty. Add something first.' };
        const cart = await this.engine.review(s);
        if (!cart.items.length) return { error: 'The order is empty. Add something first.' };
        await this.onCheckout(cart);
        return { shown: true, total: cart.total, currency: cart.currency, note: 'Summary is on screen. The user must tap Place order.' };
      }
      case 'cancel_order':
        await this.onCancel?.();
        await this.engine.cancel(s);
        this.done = true;
        return { cancelled: true };
      default:
        return { error: `Unknown tool ${name}` };
    }
  }
}

function summarize(cart) {
  return {
    restaurant: cart.restaurantName,
    items: cart.items.map((i) => ({ name: i.name, quantity: i.count, price: i.total, choices: i.options })),
    total: cart.total,
    currency: cart.currency,
    eta_minutes: cart.etaMinutes,
  };
}
