// services/spam/spamStore.js
//
// Disk-backed memory for the anti-spam system (data/spamCases.json), so both
// of these survive a restart:
//   - alerts:  open (unresolved) alerts, keyed "guildId:userId"
//   - history: what staff decided about a user before, per guild

const fs = require('fs');
const path = require('path');
const logger = require('../../utils/logger');

const STORE_PATH = path.join(__dirname, '../../data/spamCases.json');

function load() {
  if (!fs.existsSync(STORE_PATH)) return { alerts: {}, history: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return { alerts: parsed.alerts || {}, history: parsed.history || {} };
  } catch (err) {
    // Keep the unreadable file: the next save would otherwise wipe every
    // user's offence history for good.
    const backup = `${STORE_PATH}.corrupt-${Date.now()}`;
    logger.error(`[SPAM][STORE] Could not read ${STORE_PATH}, moved to ${backup}: ${err.message}`);
    fs.renameSync(STORE_PATH, backup);
    return { alerts: {}, history: {} };
  }
}

const state = load();

function save() {
  try {
    fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
    // Write then rename, so a crash mid-write can't leave half a file.
    fs.writeFileSync(`${STORE_PATH}.tmp`, JSON.stringify(state, null, 2));
    fs.renameSync(`${STORE_PATH}.tmp`, STORE_PATH);
  } catch (err) {
    logger.error(`[SPAM][STORE] Failed to save: ${err.message}`);
  }
}

module.exports = {
  getAlert(key) {
    return state.alerts[key] || null;
  },

  setAlert(key, alert) {
    state.alerts[key] = alert;
    save();
  },

  deleteAlert(key) {
    delete state.alerts[key];
    save();
  },

  clearAlerts() {
    const count = Object.keys(state.alerts).length;
    state.alerts = {};
    save();
    return count;
  },

  /** @returns {Array<{type:'warning'|'kick'|'ban'|'falsePositive', at:number, by:string}>} */
  getHistory(guildId, userId) {
    return state.history[guildId]?.[userId] || [];
  },

  addHistory(guildId, userId, type, moderatorId) {
    state.history[guildId] ||= {};
    state.history[guildId][userId] ||= [];
    state.history[guildId][userId].push({ type, at: Date.now(), by: moderatorId });
    save();
  },

  /** A kick (or an earlier ban) means the next confirmed offence is a ban. */
  wasRemovedBefore(guildId, userId) {
    return this.getHistory(guildId, userId).some(e => e.type === 'kick' || e.type === 'ban');
  }
};
