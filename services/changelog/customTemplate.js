// services/changelog/customTemplate.js
//
// Changelog wording edited in the Admin Panel, saved per server in
// config/changelogTemplates.json. Returns the header embeds, or null when
// nothing has been saved so the template's own wording is used.
const fs = require('fs');
const path = require('path');
const { EmbedBuilder } = require('discord.js');
const logger = require('../../utils/logger');

const FILE = path.join(__dirname, '../../config/changelogTemplates.json');

module.exports = function customHeader(guildId, templateName, revisionInfo, template) {
  try {
    if (!fs.existsSync(FILE)) return null;
    const custom = JSON.parse(fs.readFileSync(FILE, 'utf8'))[guildId]?.[templateName];
    if (!custom?.title) return null;

    const { collections, gameVersion } = revisionInfo;
    const fill = text => text
      .replaceAll('{name}', collections.map(c => `${c.display}-${c.newRev}`).join('/'))
      .replaceAll('{revision}', collections.map(c => c.newRev).join('/'))
      .replaceAll('{gameVersion}', String(gameVersion));

    const header = new EmbedBuilder()
      .setTitle(fill(custom.title).slice(0, 256))
      .setColor(template.getColor('header'));
    if (custom.message) header.setDescription(fill(custom.message).slice(0, 4096));

    const picture = custom.picture
      || (collections.length === 1 && template.getCollectionImage
        ? template.getCollectionImage(collections[0].slug)
        : null);
    if (picture) header.setThumbnail(picture);

    const embeds = [header];
    if (custom.secondTitle && custom.secondMessage) {
      embeds.push(new EmbedBuilder()
        .setTitle(fill(custom.secondTitle).slice(0, 256))
        .setDescription(fill(custom.secondMessage).slice(0, 4096))
        .setColor(template.getColor('warning')));
    }
    return embeds;
  } catch (err) {
    logger.error(`[CHANGELOG] Couldn't use the saved wording for ${templateName}: ${err.message}`);
    return null;
  }
};
