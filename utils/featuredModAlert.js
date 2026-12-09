// utils/featuredModAlert.js
//
// Warns #bot-alerts when a Preem Edition revision removes a mod that still
// has a card on the website's Features page. Nothing on the site is edited --
// someone takes the card down by hand.
//
// The cards are read from the Features page on GitHub each time, so there is
// no second list to maintain. A card's mod comes from its popup:
//   1. data-nexus="123" (or "123 456") on the card's <button>, if present
//   2. otherwise the links on its "**Mod page:**" line
//   3. otherwise the link on its "Feature of the [..](..) mod" line

const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');
const logger = require('./logger');

const SITE_GUILD_ID = '1543366600525217802';
const PREEM_EDITION_SLUG = 'buqwx3';
const FEATURES_URL = 'https://raw.githubusercontent.com/mquiny/Preem-Team/main/docs/features/index.md';
const SPAM_CONFIG_PATH = path.join(__dirname, '..', 'config', 'spamConfig.json');

function modIds(text) {
  return [...text.matchAll(/nexusmods\.com\/cyberpunk2077\/mods\/(\d+)/g)].map(m => m[1]);
}

function parseCards(markdown) {
  const page = markdown.replace(/\r\n/g, '\n');
  const buttons = page.matchAll(/<button [^>]*class="pt-mod-card"[^>]*>\s*<span class="pt-mod-card-name">([^<]+)<\/span>/g);

  return [...buttons].map(button => {
    const dialogId = button[0].match(/data-pt-feature-open="([^"]+)"/)[1];
    const dialogStart = page.indexOf(`id="${dialogId}"`);
    const lines = page.slice(dialogStart, page.indexOf('</dialog>', dialogStart)).split('\n');

    const override = button[0].match(/data-nexus="([^"]*)"/);
    let ids = override ? override[1].split(/[\s,]+/).filter(Boolean) : [];
    if (!ids.length) ids = lines.filter(l => /\*\*Mod pages?:\*\*/.test(l)).flatMap(modIds);
    if (!ids.length) ids = lines.filter(l => /Feature of the \[/.test(l)).flatMap(modIds);

    return { name: button[1].trim(), ids };
  });
}

// Cards whose mod is in this revision's removed list. computeDiff() keys by
// mod id, so a mod only counts as removed once none of its files remain.
function findRemovedCards(cards, removedMods) {
  const removed = new Set(
    removedMods.filter(m => m.domainName === 'cyberpunk2077').map(m => String(m.modId))
  );
  return cards.filter(card => card.ids.some(id => removed.has(id)));
}

function buildMessage(version, hits) {
  const one = hits.length === 1;
  return [
    `⚠️ **${version}** removes ${one ? 'a mod that still has' : 'mods that still have'} a card on the Features page:`,
    ...hits.map(card => {
      const links = card.ids.map(id => `<https://www.nexusmods.com/cyberpunk2077/mods/${id}>`).join(' ');
      return `• **${card.name}** ${links}`;
    }),
    `Please remove the ${one ? 'card' : 'cards'} from the website: <https://preem.team/features/>`
  ].join('\n').slice(0, 2000);
}

// Same channel the anti-spam alerts use for this server, so
// /antispam set-alert-channel moves both.
function alertChannelId() {
  const config = JSON.parse(fs.readFileSync(SPAM_CONFIG_PATH, 'utf8'));
  return config.guilds?.[SITE_GUILD_ID]?.alertChannelId;
}

async function send(client, content) {
  const channelId = alertChannelId();
  if (!channelId) throw new Error('No alert channel set for the Preem Team server');
  const channel = await client.channels.fetch(channelId);
  await channel.send({ content, allowedMentions: { parse: [] } });
}

/**
 * Never throws: a failed check must not break the changelog post.
 */
async function alertRemovedFeaturedMods(client, slug, version, removedMods) {
  if (slug !== PREEM_EDITION_SLUG || !removedMods?.length) return;

  try {
    const res = await fetch(FEATURES_URL, { timeout: 15000 });
    if (!res.ok) throw new Error(`Features page request returned ${res.status}`);
    const cards = parseCards(await res.text());
    if (!cards.length) throw new Error('Found no cards on the Features page');

    const hits = findRemovedCards(cards, removedMods);
    if (!hits.length) {
      logger.info(`[FEATURE ALERT] ${version}: no featured mods removed`);
      return;
    }

    await send(client, buildMessage(version, hits));
    logger.info(`[FEATURE ALERT] ${version}: alerted for ${hits.map(c => c.name).join(', ')}`);
  } catch (error) {
    logger.error(`[FEATURE ALERT] Check failed for ${version}: ${error.message}`);
    // Say so in the channel too, or a removal could slip by unnoticed.
    await send(client, `⚠️ Couldn't check whether **${version}** removed any featured mods. Please compare its removed list with <https://preem.team/features/>`)
      .catch(err => logger.error(`[FEATURE ALERT] Couldn't post the failure notice: ${err.message}`));
  }
}

module.exports = { alertRemovedFeaturedMods, parseCards, findRemovedCards, buildMessage };
