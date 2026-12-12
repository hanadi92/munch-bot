// Order sessions shared by the text and voice flows. One open order per Discord user.
// The engine is the only place that calls checkout, and it does so at most once per confirmed basket.
import { EventEmitter } from 'node:events';
import { CareemToolError } from '../careem/mcpClient.js';
import { RateLimitedError } from '../careem/limiter.js';

export const State = Object.freeze({
  BUILDING: 'building',
  PLACING: 'placing',
  PLACED: 'placed',
  UNCERTAIN: 'uncertain', // checkout request may have reached Careem; never resend
  CANCELLED: 'cancelled',
});

export class OrderEngine extends EventEmitter {
  /**
   * @param {object} opts
   * @param {import('../careem/food.js').FoodService} opts.food
   * @param {number} [opts.ttlMs]
   */
  constructor({ food, ttlMs = 30 * 60 * 1000 }) {
    super();
    this.food = food;
    this.ttlMs = ttlMs;
    this.sessions = new Map();
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  get(userId) {
    const s = this.sessions.get(userId);
    if (s && Date.now() - s.touchedAt > this.ttlMs) {
      this.sessions.delete(userId);
      return null;
    }
    if (s) s.touchedAt = Date.now();
    return s || null;
  }

  /** Starts (or restarts) an order for the user. */
  start(userId, extra = {}) {
    const s = {
      userId,
      state: State.BUILDING,
      loc: null,
      restaurantId: null,
      restaurantName: null,
      results: [],
      pending: null, // item being customised: { restaurantId, itemId, name, price, groups, index, chosen }
      shownTotal: null,
      lastCart: null,
      createdAt: Date.now(),
      touchedAt: Date.now(),
      ...extra,
    };
    this.sessions.set(userId, s);
    return s;
  }

  end(userId) {
    this.sessions.delete(userId);
  }

  sweep() {
    const now = Date.now();
    for (const [u, s] of this.sessions) if (now - s.touchedAt > this.ttlMs) this.sessions.delete(u);
  }

  assertBuilding(s) {
    if (s.state === State.PLACED) throw new Error('This order was already placed. Start a new one with /order.');
    if (s.state === State.PLACING) throw new Error('This order is being placed right now.');
    if (s.state === State.UNCERTAIN) throw new Error('The last checkout did not get an answer from Careem. Check /status before ordering again.');
    if (s.state === State.CANCELLED) throw new Error('This order was cancelled. Start a new one with /order.');
  }

  /** Switches the order to a restaurant. Baskets are per restaurant on Careem. */
  setRestaurant(s, restaurantId, restaurantName) {
    s.restaurantId = restaurantId;
    s.restaurantName = restaurantName || s.restaurantName;
  }

  async addItem(s, { restaurantId, itemId, count = 1, optionIds = [] }) {
    this.assertBuilding(s);
    if (s.restaurantId && s.restaurantId !== restaurantId) {
      throw new Error(`Your order is from ${s.restaurantName || 'another restaurant'}. Finish or cancel it before adding items from a different restaurant.`);
    }
    this.setRestaurant(s, restaurantId);
    const cart = await this.food.addItem(s.userId, s.loc, restaurantId, itemId, { count, optionIds });
    s.restaurantName = cart.restaurantName || s.restaurantName;
    s.shownTotal = null; // any change requires a fresh look at the total
    return cart;
  }

  async removeItem(s, itemUuid) {
    this.assertBuilding(s);
    await this.food.removeItem(s.userId, s.loc, s.restaurantId, itemUuid);
    s.shownTotal = null;
  }

  /** Gets the priced basket and records the total the user is being shown. */
  async review(s) {
    if (!s.restaurantId) throw new Error('Your order is empty.');
    const cart = await this.food.cart(s.userId, s.loc, s.restaurantId);
    s.lastCart = cart;
    s.shownTotal = cart.total;
    s.restaurantName = cart.restaurantName || s.restaurantName;
    return cart;
  }

  /**
   * Places the order the user just confirmed.
   * Returns { status: 'placed' | 'price_changed' | 'empty' | 'duplicate' | 'failed' | 'uncertain', ... }.
   */
  async place(s) {
    if (s.state === State.PLACING || s.state === State.PLACED) return { status: 'duplicate' };
    if (s.state === State.UNCERTAIN) return { status: 'uncertain', message: 'Check /status before ordering again.' };
    if (s.state === State.CANCELLED) return { status: 'failed', message: 'This order was cancelled.' };
    if (s.shownTotal === null) return { status: 'price_changed', cart: await this.review(s) };

    s.state = State.PLACING;
    let fresh;
    try {
      fresh = await this.food.cart(s.userId, s.loc, s.restaurantId);
    } catch (err) {
      s.state = State.BUILDING;
      return { status: 'failed', message: err.message };
    }
    if (!fresh.items.length || fresh.total === null) {
      s.state = State.BUILDING;
      return { status: 'empty' };
    }
    if (Math.abs(fresh.total - s.shownTotal) > 0.009) {
      s.state = State.BUILDING;
      s.lastCart = fresh;
      s.shownTotal = fresh.total;
      return { status: 'price_changed', cart: fresh };
    }

    try {
      const result = await this.food.checkout(s.userId, s.loc, fresh);
      s.state = State.PLACED;
      s.result = result;
      this.emit('placed', s, result);
      return { status: 'placed', result, cart: fresh };
    } catch (err) {
      if (err instanceof CareemToolError && err.uncertain) {
        s.state = State.UNCERTAIN;
        this.emit('uncertain', s, err);
        return { status: 'uncertain', message: 'Careem did not answer. Your order may have gone through: check /status before ordering again.' };
      }
      s.state = State.BUILDING;
      if (err instanceof RateLimitedError) {
        // Nothing was sent, or Careem turned it away: the shown total still stands, so a later tap can place it.
        return { status: 'failed', message: `${err.message.replace(/a few seconds/, `${err.retryAfterSeconds} s`)} Nothing was ordered.` };
      }
      s.shownTotal = null; // Careem refused, so nothing was placed; the user must review and confirm again
      return { status: 'failed', message: humanizeCheckoutError(err.message) };
    }
  }

  async cancel(s, { clearBasket = true } = {}) {
    if (s.state === State.PLACED || s.state === State.PLACING) return false;
    if (clearBasket && s.restaurantId && s.state !== State.UNCERTAIN) {
      await this.food.clearCart(s.userId, s.loc, s.restaurantId).catch(() => {});
    }
    s.state = State.CANCELLED;
    this.emit('cancelled', s);
    this.end(s.userId);
    return true;
  }
}

export function humanizeCheckoutError(message = '') {
  if (/409/.test(message)) return 'The price changed before checkout. Review the new total and confirm again.';
  if (/402/.test(message)) return 'Your payment method was declined. Update it in the Careem app, then try again.';
  if (/503/.test(message)) return 'Careem is busy right now. Nothing was charged; try again in a minute.';
  if (/save|saved/i.test(message)) return 'Careem needs this address saved in the app before it can deliver there.';
  if (/deliver/i.test(message)) return 'This restaurant does not deliver to your address.';
  return `Careem could not place the order: ${message}`;
}
