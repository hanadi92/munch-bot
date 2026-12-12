// Slash commands and button/select handling for text ordering.
// Every reply is ephemeral: only the person ordering sees menus, prices and the address.
import { MessageFlags } from 'discord.js';
import { NotLinkedError } from '../careem/mcpClient.js';
import { RateLimitedError } from '../careem/limiter.js';
import { State } from '../order/engine.js';
import * as ui from './ui.js';

const EPHEMERAL = { flags: MessageFlags.Ephemeral };

export class TextFlow {
  /**
   * @param {object} deps
   * @param {import('../order/engine.js').OrderEngine} deps.engine
   * @param {import('../careem/food.js').FoodService} deps.food
   * @param {import('../careem/oauth.js').CareemAuth} deps.auth
   * @param {ReturnType<import('../config.js').loadConfig>} deps.config
   * @param {import('../careem/mcpClient.js').CareemMcp} [deps.mcp]
   * @param {import('../careem/limiter.js').Cooldown} [deps.cooldown] minimum time between /order commands
   */
  constructor({ engine, food, auth, config, mcp = null, cooldown = null }) {
    this.engine = engine;
    this.food = food;
    this.auth = auth;
    this.config = config;
    this.mcp = mcp;
    this.cooldown = cooldown;
  }

  // ---------- slash commands ----------

  async link(interaction) {
    if (this.config.careem.authMode === 'none') {
      return interaction.reply({ ...EPHEMERAL, content: 'Sandbox mode: no Careem login is needed. Try /order.' });
    }
    const userId = interaction.user.id;
    const url = this.auth.startLink(userId, async ({ ok, error }) => {
      await interaction
        .editReply(ui.text(ok ? 'Your Careem account is linked. Order with **/order** or **/voiceorder**.' : `Linking failed: ${error}. Run /link to try again.`))
        .catch(() => {});
    });
    return interaction.reply({ ...EPHEMERAL, ...ui.linkMessage(url) });
  }

  async unlink(interaction) {
    const userId = interaction.user.id;
    const existed = await this.auth.unlink(userId);
    this.engine.end(userId);
    this.mcp?.forget(userId);
    return interaction.reply({
      ...EPHEMERAL,
      content: existed ? 'Your Careem account is unlinked and its tokens are deleted from this bot.' : 'No Careem account was linked.',
    });
  }

  async order(interaction) {
    const userId = interaction.user.id;
    const query = interaction.options.getString('what', true).trim();
    const wait = this.cooldown?.hit(`order:${userId}`) || 0;
    if (wait) {
      return interaction.reply({ ...EPHEMERAL, content: `Easy there! Try /order again in ${Math.ceil(wait / 1000)} s.` });
    }
    await interaction.deferReply(EPHEMERAL);
    await this.guard(interaction, async () => {
      if (!(await this.auth.isLinked(userId))) return interaction.editReply(ui.text('Link your Careem account first with **/link**.'));
      const s = this.engine.start(userId, { query, channel: 'text' });
      const picked = await this.pickAddress(interaction, s);
      if (!picked) return;
      return this.showSearch(interaction, s);
    });
  }

  async status(interaction) {
    await interaction.deferReply(EPHEMERAL);
    await this.guard(interaction, async () => {
      const orders = await this.food.ongoingOrders(interaction.user.id);
      return interaction.editReply(ui.statusMessage(orders));
    });
  }

  /** Loads saved addresses; picks the only one or asks. Returns true when a location is set. */
  async pickAddress(interaction, s) {
    const addresses = await this.food.addresses(s.userId);
    if (!addresses.length) {
      await interaction.editReply(ui.text('You have no saved addresses in Careem. Add one in the Careem app, then try again.'));
      return false;
    }
    s.addresses = addresses;
    if (addresses.length === 1) {
      s.loc = addresses[0];
      return true;
    }
    await interaction.editReply(ui.addressPicker(s.userId, addresses));
    return false;
  }

  async showSearch(interaction, s) {
    const results = await this.food.searchDishes(s.userId, s.loc, s.query);
    s.results = results;
    return interaction.editReply(ui.dishPicker(s.userId, s.query, results));
  }

  // ---------- components ----------

  async component(interaction) {
    const parsed = ui.parseCid(interaction.customId);
    if (!parsed) return false;
    if (parsed.userId !== interaction.user.id) {
      await interaction.reply({ ...EPHEMERAL, content: 'This order belongs to someone else. Start your own with /order.' });
      return true;
    }
    const s = this.engine.get(interaction.user.id);
    if (!s) {
      await interaction.update(ui.text('This order expired. Start a new one with /order.'));
      return true;
    }
    await interaction.deferUpdate();
    await this.guard(interaction, () => this.dispatch(interaction, s, parsed));
    return true;
  }

  async dispatch(interaction, s, { action, arg }) {
    const values = interaction.isStringSelectMenu?.() ? interaction.values : [];
    switch (action) {
      case 'addr': {
        s.loc = s.addresses?.[Number(values[0])];
        if (!s.loc) return interaction.editReply(ui.text('That address is no longer available. Run /order again.'));
        if (s.onAddress) return s.onAddress(interaction); // voice order: start the call now
        return this.showSearch(interaction, s);
      }
      case 'dish': {
        const [restaurantId, itemId] = values[0].split(':').map(Number);
        const r = s.results.find((x) => x.restaurantId === restaurantId);
        const item = r?.items.find((i) => i.id === itemId);
        return this.beginItem(interaction, s, { restaurantId, restaurantName: r?.restaurantName, itemId, name: item?.name, price: item?.price });
      }
      case 'menu': {
        const itemId = Number(values[0]);
        const item = s.menu?.items.find((i) => i.id === itemId);
        return this.beginItem(interaction, s, { restaurantId: s.restaurantId, restaurantName: s.restaurantName, itemId, name: item?.name, price: item?.price });
      }
      case 'menupage':
        return interaction.editReply(ui.menuPicker(s.userId, s.menu, Number(arg) || 0));
      case 'opt':
      case 'optskip': {
        const p = s.pending;
        if (!p || String(p.index) !== arg) return this.showReview(interaction, s);
        if (action === 'opt') p.chosen.push(...values);
        p.index += 1;
        if (p.index < p.groups.length) return interaction.editReply(ui.optionPicker(s.userId, p));
        return this.commitItem(interaction, s);
      }
      case 'more': {
        if (!s.restaurantId) return interaction.editReply(ui.text('Start with /order and a dish name.'));
        s.menu = await this.food.menu(s.userId, s.loc, s.restaurantId);
        return interaction.editReply(ui.menuPicker(s.userId, s.menu, 0));
      }
      case 'review':
        return this.showReview(interaction, s);
      case 'rmlist': {
        const cart = await this.engine.review(s);
        return interaction.editReply(ui.removePicker(s, cart));
      }
      case 'rm': {
        await this.engine.removeItem(s, values[0]);
        return this.showReview(interaction, s, 'Item removed.');
      }
      case 'place':
        return this.place(interaction, s);
      case 'cancel': {
        const ok = await this.engine.cancel(s);
        return interaction.editReply(ui.text(ok ? 'Order cancelled. Nothing was charged.' : 'This order was already placed. Track it with /status.'));
      }
      default:
        return interaction.editReply(ui.text('Unknown action. Start again with /order.'));
    }
  }

  async beginItem(interaction, s, item) {
    this.engine.assertBuilding(s);
    if (s.restaurantId && s.restaurantId !== item.restaurantId) {
      return interaction.editReply(
        ui.text(`Your order is from ${s.restaurantName}. Place or cancel it before ordering from ${item.restaurantName || 'another restaurant'}.`),
      );
    }
    this.engine.setRestaurant(s, item.restaurantId, item.restaurantName);
    const opts = await this.food.itemOptions(s.userId, s.loc, item.restaurantId, item.itemId);
    s.pending = { ...item, name: item.name || opts.itemName, groups: opts.groups, index: 0, chosen: [] };
    if (opts.groups.length) return interaction.editReply(ui.optionPicker(s.userId, s.pending));
    return this.commitItem(interaction, s);
  }

  async commitItem(interaction, s) {
    const p = s.pending;
    s.pending = null;
    await this.engine.addItem(s, { restaurantId: p.restaurantId, itemId: p.itemId, optionIds: p.chosen });
    return this.showReview(interaction, s, `Added **${p.name}**. Check your order, then tap **Place order**.`);
  }

  async showReview(interaction, s, note) {
    const cart = await this.engine.review(s);
    return interaction.editReply(ui.reviewMessage(s, cart, note));
  }

  async place(interaction, s) {
    await interaction.editReply({ content: 'Placing your order…', embeds: [], components: [] });
    const r = await this.engine.place(s);
    switch (r.status) {
      case 'placed':
        this.engine.end(s.userId);
        return interaction.editReply(ui.placedMessage(s, r.cart, r.result));
      case 'price_changed':
        return interaction.editReply(ui.reviewMessage(s, r.cart, '⚠️ The total changed. Check the new total and tap **Place order** again.'));
      case 'empty':
        return interaction.editReply(ui.text('Your basket is empty now. Start again with /order.'));
      case 'duplicate':
        return interaction.editReply(ui.text(s.state === State.PLACED ? 'Already placed. Track it with /status.' : 'Already placing this order…'));
      case 'uncertain':
        return interaction.editReply(ui.text(`⚠️ ${r.message}`));
      default: {
        const cart = await this.engine.review(s).catch(() => null);
        return interaction.editReply(cart ? ui.reviewMessage(s, cart, `⚠️ ${r.message}`) : ui.text(`⚠️ ${r.message}`));
      }
    }
  }

  async guard(interaction, fn) {
    try {
      return await fn();
    } catch (err) {
      const msg =
        err instanceof NotLinkedError
          ? 'Your Careem login expired or was removed. Run **/link** to connect again.'
          : err instanceof RateLimitedError
            ? `${err.message.replace(/a few seconds/, `${err.retryAfterSeconds} s`)}`
            : `Something went wrong: ${err.message}`;
      if (!(err instanceof NotLinkedError) && !(err instanceof RateLimitedError)) console.error('[order]', err);
      const payload = ui.text(msg);
      if (interaction.deferred || interaction.replied) return interaction.editReply(payload).catch(() => {});
      return interaction.reply({ ...EPHEMERAL, ...payload }).catch(() => {});
    }
  }
}
