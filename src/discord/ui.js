// Message builders for the ordering flow. Everything here is shown in private (ephemeral) replies.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} from 'discord.js';

export const BRAND = 0x00b04f;

/** Custom ids: o|<action>|<ownerUserId>|<arg>. The owner check stops anyone else's clicks. */
export const cid = (action, userId, arg = '') => `o|${action}|${userId}|${arg}`.slice(0, 100);
export function parseCid(id) {
  const [prefix, action, userId, ...rest] = String(id).split('|');
  if (prefix !== 'o') return null;
  return { action, userId, arg: rest.join('|') };
}

const clip = (s, n) => {
  const str = String(s ?? '');
  return str.length > n ? `${str.slice(0, n - 1)}…` : str;
};

export function money(value, currency) {
  if (value === null || value === undefined) return '—';
  const v = Number(value).toFixed(2);
  return currency ? `${currency} ${v}` : v;
}

export function text(content) {
  return { content, embeds: [], components: [] };
}

export function addressPicker(userId, addresses) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(cid('addr', userId))
    .setPlaceholder('Deliver to…')
    .addOptions(
      addresses.slice(0, 25).map((a, i) => ({
        label: clip(a.label, 100),
        description: clip(a.text || ' ', 100),
        value: String(i),
      })),
    );
  return { content: 'Where should this go?', embeds: [], components: [new ActionRowBuilder().addComponents(menu)] };
}

/** Dish search results as one select: "Pepperoni Pizza · AED 46" / "Pizza Piazza · 20-30 min · 4.6". */
export function dishPicker(userId, query, restaurants) {
  const options = [];
  const open = [...restaurants].sort((a, b) => Number(b.available) - Number(a.available));
  for (const r of open) {
    if (!r.available) continue;
    for (const item of r.items) {
      if (options.length >= 25) break;
      options.push({
        label: clip(`${item.name} · ${money(item.price, r.currency)}`, 100),
        description: clip([r.restaurantName, r.eta ? `${r.eta} min` : null, r.rating ? `★ ${r.rating}` : null].filter(Boolean).join(' · '), 100),
        value: `${r.restaurantId}:${item.id}`,
      });
    }
  }
  if (!options.length) {
    return text(`No open restaurants near you have “${query}” right now. Try another dish or restaurant name.`);
  }
  const menu = new StringSelectMenuBuilder().setCustomId(cid('dish', userId)).setPlaceholder('Pick a dish').addOptions(options);
  return {
    content: `Here's what I found for **${clip(query, 80)}**:`,
    embeds: [],
    components: [new ActionRowBuilder().addComponents(menu), new ActionRowBuilder().addComponents(cancelButton(userId))],
  };
}

export function menuPicker(userId, menu, page = 0) {
  const per = 25;
  const items = menu.items;
  const pages = Math.max(1, Math.ceil(items.length / per));
  const slice = items.slice(page * per, page * per + per);
  if (!slice.length) return text(`${menu.restaurantName} has no items available right now.`);
  const select = new StringSelectMenuBuilder()
    .setCustomId(cid('menu', userId, String(page)))
    .setPlaceholder(`Add from ${clip(menu.restaurantName, 60)}${pages > 1 ? ` (${page + 1}/${pages})` : ''}`)
    .addOptions(
      slice.map((i) => ({
        label: clip(`${i.name} · ${money(i.price, menu.currency)}`, 100),
        description: clip(i.category || ' ', 100),
        value: String(i.id),
      })),
    );
  const nav = new ActionRowBuilder();
  if (page > 0) nav.addComponents(new ButtonBuilder().setCustomId(cid('menupage', userId, String(page - 1))).setLabel('Previous').setStyle(ButtonStyle.Secondary));
  if (page < pages - 1) nav.addComponents(new ButtonBuilder().setCustomId(cid('menupage', userId, String(page + 1))).setLabel('More items').setStyle(ButtonStyle.Secondary));
  nav.addComponents(new ButtonBuilder().setCustomId(cid('review', userId)).setLabel('Back to my order').setStyle(ButtonStyle.Secondary));
  return { content: 'What else would you like?', embeds: [], components: [new ActionRowBuilder().addComponents(select), nav] };
}

/** One option group at a time (size, then crust, then extras...). */
export function optionPicker(userId, pending) {
  const g = pending.groups[pending.index];
  const max = Math.max(1, Math.min(g.max || 1, g.options.length, 25));
  const min = Math.min(g.required ? Math.max(1, g.min) : 1, max);
  const select = new StringSelectMenuBuilder()
    .setCustomId(cid('opt', userId, String(pending.index)))
    .setPlaceholder(clip(`${g.name}${g.required ? '' : ' (optional)'}`, 150))
    .setMinValues(min)
    .setMaxValues(max)
    .addOptions(
      g.options.slice(0, 25).map((o) => ({
        label: clip(o.price ? `${o.name} (+${money(o.price)})` : o.name, 100),
        value: o.id,
      })),
    );
  const buttons = new ActionRowBuilder();
  if (!g.required) buttons.addComponents(new ButtonBuilder().setCustomId(cid('optskip', userId, String(pending.index))).setLabel('No thanks').setStyle(ButtonStyle.Secondary));
  buttons.addComponents(cancelButton(userId));
  return {
    content: `**${clip(pending.name, 80)}** · step ${pending.index + 1} of ${pending.groups.length}: ${g.name}${max > 1 ? ` (up to ${max})` : ''}`,
    embeds: [],
    components: [new ActionRowBuilder().addComponents(select), buttons],
  };
}

export function cartEmbed(session, cart) {
  const cur = cart.currency;
  const lines = cart.items.map((i) => {
    const opts = i.options.length ? `\n  ${clip(i.options.join(', '), 200)}` : '';
    return `**${i.count}×** ${i.name} — ${money(i.total, cur)}${opts}`;
  });
  const embed = new EmbedBuilder()
    .setColor(BRAND)
    .setTitle(clip(`Your order from ${cart.restaurantName || session.restaurantName || 'the restaurant'}`, 256))
    .setDescription(lines.join('\n') || '_Empty_');
  const breakdown = cart.breakdown.filter((b) => b.label && b.value !== null && !/^total$/i.test(b.label));
  if (breakdown.length) embed.addFields({ name: 'Price', value: clip(breakdown.map((b) => `${b.label}: ${money(b.value, cur)}`).join('\n'), 1024) });
  embed.addFields({ name: 'Total', value: `**${money(cart.total, cur)}**`, inline: true });
  if (cart.etaMinutes) embed.addFields({ name: 'Arrives in', value: `~${cart.etaMinutes} min`, inline: true });
  if (session.loc) embed.addFields({ name: 'Deliver to', value: clip(`${session.loc.label}${session.loc.text ? ` — ${session.loc.text}` : ''}`, 1024) });
  embed.setFooter({ text: `Paying with: ${cart.paymentType || 'your default Careem payment method'} · Only you can see this.` });
  return embed;
}

/** The private summary with the Place order button. */
export function reviewMessage(session, cart, note) {
  const uid = session.userId;
  if (!cart.items.length) {
    return {
      content: note || 'Your order is empty.',
      embeds: [],
      components: [new ActionRowBuilder().addComponents(addMoreButton(uid), cancelButton(uid))],
    };
  }
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(cid('place', uid)).setLabel(clip(`Place order · ${money(cart.total, cart.currency)}`, 80)).setStyle(ButtonStyle.Success),
    addMoreButton(uid),
    new ButtonBuilder().setCustomId(cid('rmlist', uid)).setLabel('Remove an item').setStyle(ButtonStyle.Secondary),
    cancelButton(uid),
  );
  return { content: note || 'Check your order, then tap **Place order**.', embeds: [cartEmbed(session, cart)], components: [row] };
}

export function removePicker(session, cart) {
  const select = new StringSelectMenuBuilder()
    .setCustomId(cid('rm', session.userId))
    .setPlaceholder('Remove which item?')
    .addOptions(cart.items.slice(0, 25).map((i) => ({ label: clip(`${i.count}× ${i.name}`, 100), value: i.uuid })));
  return {
    content: 'Pick an item to remove:',
    embeds: [cartEmbed(session, cart)],
    components: [
      new ActionRowBuilder().addComponents(select),
      new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(cid('review', session.userId)).setLabel('Back').setStyle(ButtonStyle.Secondary)),
    ],
  };
}

export function placedMessage(session, cart, result) {
  const embed = new EmbedBuilder()
    .setColor(BRAND)
    .setTitle('Order placed')
    .setDescription(
      [
        `${cart.restaurantName || session.restaurantName || 'The restaurant'} has your order.`,
        result.orderId ? `Order number: **${result.orderId}**` : null,
        `Charged: **${money(result.amount, result.currency || cart.currency)}** (${result.paymentType || 'default payment'})`,
        cart.etaMinutes ? `Arrives in about ${cart.etaMinutes} min.` : null,
        'Track it any time with **/status**.',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  const components = [];
  if (result.paymentLink && /^https:\/\//.test(result.paymentLink)) {
    components.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(result.paymentLink).setLabel('Finish payment in Careem')));
  }
  return { content: '', embeds: [embed], components };
}

export function statusMessage(orders) {
  if (!orders.length) return text('You have no food orders on the way right now.');
  const embed = new EmbedBuilder().setColor(BRAND).setTitle('Your orders on the way');
  for (const o of orders) {
    embed.addFields({
      name: clip(`${o.restaurantName} · #${o.referenceId}`, 256),
      value: clip(
        [
          `Status: **${prettyStatus(o.status)}**`,
          o.etaMinutes !== null ? `Arrives in ~${o.etaMinutes} min` : null,
          o.total !== null ? `Total: ${money(o.total, o.currency)}` : null,
          o.items.length ? o.items.join(', ') : null,
        ]
          .filter(Boolean)
          .join('\n'),
        1024,
      ),
    });
  }
  return { content: '', embeds: [embed], components: [] };
}

/** Shown when someone without access runs /voiceorder. Text ordering stays free. */
export function voicePaywall(access, paywall) {
  const content =
    access.reason === 'limit'
      ? `You've used all ${access.limit} voice orders for this month. They reset on the 1st. You can still order by text with **/order**.`
      : 'Voice ordering is for subscribers. Subscribe to get the Voice role, then run /voiceorder again. Ordering by text with **/order** is free.';
  const components = [];
  if (access.reason === 'subscribe' && /^https:\/\//.test(paywall.subscribeUrl || '')) {
    components.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(paywall.subscribeUrl).setLabel('Subscribe for voice ordering')));
  }
  return { content, embeds: [], components };
}

export function linkMessage(url) {
  return {
    content:
      'Log in to Careem in your browser to link your account. Only your own Careem account is used, and you confirm every order before it is placed. The link expires in 10 minutes.',
    embeds: [],
    components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel('Log in with Careem'))],
  };
}

function prettyStatus(s) {
  return String(s || 'In progress')
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/^\w/, (c) => c.toUpperCase());
}

function cancelButton(userId) {
  return new ButtonBuilder().setCustomId(cid('cancel', userId)).setLabel('Cancel').setStyle(ButtonStyle.Danger);
}

function addMoreButton(userId) {
  return new ButtonBuilder().setCustomId(cid('more', userId)).setLabel('Add more').setStyle(ButtonStyle.Secondary);
}
