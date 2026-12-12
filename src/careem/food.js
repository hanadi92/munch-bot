// Restaurant ordering on top of Careem MCP. Normalizes Careem's responses into small, stable shapes.
// Only restaurant (food) tools are used: no groceries, shops, Box or rides.

export const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
};

const priceOf = (p) => (p && typeof p === 'object' ? num(p.total ?? p.original) : num(p));
const textOf = (v) => (v && typeof v === 'object' ? v.value ?? v.localized_value ?? '' : v ?? '');

export class FoodService {
  /** @param {import('./mcpClient.js').CareemMcp} mcp */
  constructor(mcp) {
    this.mcp = mcp;
  }

  coords(loc) {
    return { latitude: loc.lat, longitude: loc.lng };
  }

  /** Saved Careem addresses for the user. */
  async addresses(userId) {
    const out = await this.mcp.call(userId, 'user_info', {});
    return (out.saved_bookmarks || [])
      .filter((b) => num(b.latitude) !== null && num(b.longitude) !== null)
      .map((b) => ({
        id: b.id,
        label: b.title || 'Saved address',
        text: b.subTitle || '',
        lat: num(b.latitude),
        lng: num(b.longitude),
        tag: b.location_tag || null,
      }));
  }

  /** Dishes matching a query across nearby restaurants. */
  async searchDishes(userId, loc, query, { limit = 10, itemsPerRestaurant = 5 } = {}) {
    const out = await this.mcp.call(userId, 'food_dish_search', {
      query,
      ...this.coords(loc),
      limit,
      items_limit: itemsPerRestaurant,
    });
    return (out.restaurants || []).map((r) => ({
      restaurantId: num(r.id),
      restaurantName: textOf(r.name),
      available: r.availability_details?.is_available !== false,
      availabilityNote: r.availability_details?.is_available === false ? r.availability_details?.title || 'Closed' : null,
      eta: r.delivery?.range || (r.delivery?.average ? `${r.delivery.average}` : null),
      rating: num(r.rating?.average),
      currency: r.currency?.code || r.currency?.label || null,
      items: (r.items?.length ? r.items : r.dishes || [])
        .filter((i) => i.active !== false)
        .map((i) => ({ id: num(i.id), name: textOf(i.name), price: priceOf(i.price), description: i.description || '' })),
    }));
  }

  /** Restaurants matching a name or cuisine. */
  async searchRestaurants(userId, loc, query, { limit = 10 } = {}) {
    const out = await this.mcp.call(userId, 'food_merchant_search', { query, ...this.coords(loc), limit });
    return (out.restaurants || []).map((r) => ({
      restaurantId: num(r.id),
      restaurantName: textOf(r.name),
      available: r.availability_details?.is_available !== false,
      eta: r.delivery?.range || null,
      rating: num(r.rating?.average),
    }));
  }

  /** Active menu items of a restaurant. */
  async menu(userId, loc, restaurantId) {
    const out = await this.mcp.call(userId, 'food_get_restaurant_menu', { restaurant_id: restaurantId, ...this.coords(loc) });
    const r = out.restaurant || {};
    const items = [];
    for (const g of r.menu?.groups || []) {
      if (g.active === false) continue;
      for (const i of g.items || []) {
        if (i.active === false) continue;
        items.push({
          id: num(i.id),
          name: textOf(i.item ?? i.name),
          price: priceOf(i.price),
          category: textOf(g.name),
          hasOptions: Array.isArray(i.groups) && i.groups.length > 0,
        });
      }
    }
    return {
      restaurantId: num(r.id) ?? restaurantId,
      restaurantName: textOf(r.name),
      available: r.availability_details?.is_available !== false,
      currency: r.menu?.currency?.code || r.currency?.code || null,
      items,
    };
  }

  /** Customization groups (size, toppings...) for one item. */
  async itemOptions(userId, loc, restaurantId, itemId) {
    const out = await this.mcp.call(userId, 'food_get_item_options', {
      restaurant_id: restaurantId,
      item_id: itemId,
      ...this.coords(loc),
    });
    const mapGroup = (g) => ({
      id: num(g.group_id),
      name: g.name || 'Options',
      required: Boolean(g.required ?? (g.min ?? 0) >= 1),
      min: num(g.min) ?? 0,
      max: num(g.max) ?? 1,
      options: (g.options || [])
        .filter((o) => o.is_active !== false)
        .map((o) => ({ id: o.catalog_option_id || `${o.group_id}::${o.option_id}`, name: o.name, price: num(o.price) ?? 0 })),
    });
    // Sub-groups (options that unlock further choices) are flattened after their parent group.
    const groups = [];
    for (const g of out.option_groups || []) {
      groups.push(mapGroup(g));
      for (const sg of g.sub_groups || []) groups.push({ ...mapGroup(sg), optional: true });
    }
    return {
      itemId: num(out.item_id) ?? itemId,
      itemName: out.item_name || '',
      currency: out.currency?.code || null,
      groups: groups.filter((g) => g.options.length > 0),
    };
  }

  /** Adds an item to the user's food basket at this restaurant. */
  async addItem(userId, loc, restaurantId, itemId, { count = 1, optionIds = [], comment } = {}) {
    const args = {
      merchant_id: restaurantId,
      catalog_item_id: String(itemId),
      count,
      ...this.coords(loc),
      domain: 'food',
      options: optionIds.length ? optionIds.map((id) => ({ catalog_option_id: id, count: 1 })) : null,
    };
    if (comment) args.comment = comment;
    const out = await this.mcp.call(userId, 'cart_add_item', args, { mutating: true });
    return this.normalizeCart(out);
  }

  async removeItem(userId, loc, restaurantId, itemUuid) {
    await this.mcp.call(
      userId,
      'cart_delete_items',
      { merchant_id: restaurantId, item_uuids: itemUuid, ...this.coords(loc), domain: 'food' },
      { mutating: true },
    );
  }

  async clearCart(userId, loc, restaurantId) {
    await this.mcp.call(userId, 'cart_delete_basket', { merchant_id: restaurantId, ...this.coords(loc), domain: 'food' }, { mutating: true });
  }

  /** Basket with live price (best promo auto-applied). */
  async cart(userId, loc, restaurantId) {
    const out = await this.mcp.call(userId, 'cart_get_basket_price', {
      merchant_id: restaurantId,
      ...this.coords(loc),
      domain: 'food',
      business_type: 'food',
    });
    return this.normalizeCart(out);
  }

  normalizeCart(out) {
    const b = out.basket || {};
    const price = out.price || {};
    const breakdown = (price.breakdown || []).map((line) => ({
      label: line.label?.title || line.title || '',
      value: num(line.value?.[0]?.price ?? line.value),
    }));
    return {
      basketId: num(b.id),
      restaurantId: num(b.merchant_id ?? out.merchant?.id),
      restaurantName: textOf(out.merchant?.name),
      etaMinutes: num(out.merchant?.eta_in_minutes),
      currency: b.currency?.code || b.currency?.label || '',
      items: (b.items || []).map((i) => ({
        uuid: i.item_uuid,
        name: i.title_localized || i.catalog_item_id,
        count: num(i.count) ?? 1,
        total: priceOf(i.price),
        options: (i.options || []).map((o) => o.name).filter(Boolean),
      })),
      subtotal: num(b.price?.net_total ?? b.price?.original),
      total: num(price.price?.total),
      totalSaving: num(price.total_saving),
      breakdown,
      paymentType: out.payment_method?.type || null,
      paymentId: num(out.payment_method?.id),
    };
  }

  /**
   * Places the order. Call once per confirmed basket and never retry automatically:
   * a retry after a timeout could place a second order.
   */
  async checkout(userId, loc, cart) {
    const args = {
      basket_id: cart.basketId,
      total_price: cart.total,
      ...this.coords(loc),
      domain: 'food',
    };
    if (loc.id && /^LOC-/i.test(loc.id)) args.location_identifier = loc.id;
    const out = await this.mcp.call(userId, 'cart_checkout', args, { mutating: true });
    const child = out.checkout?.childInvoices?.[0];
    return {
      orderId: child?.serviceReferenceId ?? null,
      invoice: child?.invoiceReference || out.checkout?.masterInvoiceReference || out.invoice_id || null,
      paymentType: out.payment_type || null,
      paymentLink: out.deep_link || null,
      amount: num(out.amount) ?? cart.total,
      currency: out.currency || cart.currency,
    };
  }

  /** Ongoing food orders with live tracking. */
  async ongoingOrders(userId, { max = 3 } = {}) {
    const out = await this.mcp.call(userId, 'get_activities', { activity_status: 'ongoing', activity_type: 'food' });
    const acts = (out.ongoing_activities || []).slice(0, max);
    const orders = [];
    for (const a of acts) {
      let t = null;
      try {
        t = await this.mcp.call(userId, 'track_activity', { activity_type: 'food', reference_id: String(a.reference_id) });
      } catch {
        t = null;
      }
      orders.push({
        referenceId: String(a.reference_id),
        restaurantName: t?.merchant_name || a.data?.merchant_name || 'Restaurant',
        status: t?.service_specific_status || t?.status || a.data?.status || a.status,
        etaMinutes: num(t?.current_eta_minutes ?? a.data?.order_delivery?.eta),
        total: num(t?.order_total ?? a.pricing?.total_price),
        currency: t?.currency || a.pricing?.currency || '',
        items: (t?.items || []).map((i) => `${i.quantity ?? 1}x ${i.name}`),
      });
    }
    return orders;
  }
}
