// services/spam/scamPhrases.js
//
// The team's own changes to the advert / scam wording checks, made in the Admin
// Panel: config/scamPhrases.json, per guild and per category:
//   { "<guildId>": { "<category>": { "builtin": true, "extra": [], "ignore": [] } } }
// Re-read whenever the file changes, so no restart is needed. Also writes
// data/scamSignals.json, which tells the panel what the categories are.

const fs = require('fs');
const path = require('path');
const logger = require('../../utils/logger');
const { SIGNALS } = require('./rules/scamSignals');

const FILE = path.join(__dirname, '../../config/scamPhrases.json');
const CATALOGUE = path.join(__dirname, '../../data/scamSignals.json');

let cache = {};
let seen = null;

function forGuild(guildId) {
  try {
    const stamp = fs.statSync(FILE).mtimeMs;
    if (stamp !== seen) {
      seen = stamp;
      cache = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    }
  } catch (err) {
    // No file just means nothing has been changed. A broken one keeps the last
    // good copy.
    if (err.code !== 'ENOENT') logger.warn(`[SPAM] Could not read scamPhrases.json: ${err.message}`);
    else cache = {};
  }
  return cache[guildId] || {};
}

function writeCatalogue() {
  try {
    fs.mkdirSync(path.dirname(CATALOGUE), { recursive: true });
    fs.writeFileSync(CATALOGUE, JSON.stringify({
      categories: SIGNALS.map(({ key, label, weight, examples }) => ({ key, label, weight, examples }))
    }, null, 2));
  } catch (err) {
    logger.warn(`[SPAM] Could not write the phrase categories: ${err.message}`);
  }
}

writeCatalogue();

module.exports = { forGuild };
