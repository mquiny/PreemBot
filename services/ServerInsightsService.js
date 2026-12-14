// services/ServerInsightsService.js
//
// Works out the figures for the Admin Panel's Statistics page and saves them to
// data/serverStats.json: active members, busiest channels, and who has been
// warned, kicked or banned. The panel only reads that file.

const fs = require('fs');
const path = require('path');
const { AuditLogEvent } = require('discord.js');
const logger = require('../utils/logger');
const { getPool } = require('../utils/database');
const moderationService = require('./ModerationService');

const STATS_PATH = path.join(__dirname, '../data/serverStats.json');
const DAY = 24 * 60 * 60 * 1000;
const KEEP_ACTIONS = 500;

function readStats() {
  try {
    return JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn(`[INSIGHTS] Could not read the last figures: ${err.message}`);
    return { guilds: {} };
  }
}

async function activity(guild) {
  const pool = await getPool();
  const since = days => new Date(Date.now() - days * DAY);
  const periods = {};

  for (const [key, days] of [['day', 1], ['week', 7], ['month', 30]]) {
    const [[totals]] = await pool.execute(
      `SELECT COUNT(DISTINCT user_id) AS users, COUNT(*) AS messages
         FROM message_analytics WHERE guild_id = ? AND created_at >= ?`,
      [guild.id, since(days)]
    );
    const [channels] = await pool.execute(
      `SELECT channel_id, COUNT(*) AS messages, COUNT(DISTINCT user_id) AS users
         FROM message_analytics WHERE guild_id = ? AND created_at >= ?
        GROUP BY channel_id ORDER BY messages DESC LIMIT 10`,
      [guild.id, since(days)]
    );
    periods[key] = {
      activeMembers: Number(totals.users),
      messages: Number(totals.messages),
      channels: channels.map(row => ({
        name: guild.channels.cache.get(row.channel_id)?.name || 'deleted channel',
        messages: Number(row.messages),
        members: Number(row.users)
      }))
    };
  }

  // The last 30 whole days (UTC), including days with nothing in them.
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const [rows] = await pool.execute(
    `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS date, COUNT(DISTINCT user_id) AS users, COUNT(*) AS messages
       FROM message_analytics
      WHERE guild_id = ? AND created_at >= ? AND created_at < ?
      GROUP BY date`,
    [guild.id, new Date(today - 30 * DAY), today]
  );
  const byDate = new Map(rows.map(row => [row.date, row]));
  const daily = [];
  for (let i = 30; i >= 1; i--) {
    const date = new Date(today - i * DAY).toISOString().slice(0, 10);
    daily.push({
      date,
      activeMembers: Number(byDate.get(date)?.users || 0),
      messages: Number(byDate.get(date)?.messages || 0)
    });
  }

  return { periods, daily };
}

/**
 * Kicks and bans from Discord's own audit log, so it doesn't matter whether
 * they were done by a button, a command, the panel or by hand. Discord keeps 45
 * days, so older entries are kept from the previous file.
 */
async function removals(guild, before) {
  const found = new Map((before || []).map(a => [a.id, a]));
  for (const [type, action] of [[AuditLogEvent.MemberKick, 'kick'], [AuditLogEvent.MemberBanAdd, 'ban']]) {
    const log = await guild.fetchAuditLogs({ type, limit: 100 });
    for (const entry of log.entries.values()) {
      found.set(entry.id, {
        id: entry.id,
        action,
        userId: entry.targetId,
        user: entry.target?.username || entry.targetId,
        by: entry.executor?.username || 'unknown',
        reason: entry.reason || '',
        at: entry.createdTimestamp
      });
    }
  }
  return [...found.values()].sort((a, b) => b.at - a.at).slice(0, KEEP_ACTIONS);
}

async function warnings(client, guild) {
  const all = Object.entries(moderationService.getAllWarnings(guild.id))
    .flatMap(([userId, list]) => list.map(w => ({ ...w, userId })))
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, KEEP_ACTIONS);
  const name = async id => (await client.users.fetch(id).catch(() => null))?.username || id;
  const out = [];
  for (const w of all) {
    out.push({
      userId: w.userId,
      user: await name(w.userId),
      by: await name(w.moderatorId),
      reason: w.reason || '',
      at: w.timestamp
    });
  }
  return out;
}

/** Each part is worked out on its own, so one failing leaves the others fresh. */
async function update(client) {
  const stats = readStats();
  stats.guilds ||= {};

  for (const [, guild] of client.guilds.cache) {
    const own = stats.guilds[guild.id] || {};
    const problems = [];
    const attempt = async (what, work) => {
      try {
        await work();
      } catch (err) {
        problems.push(what);
        logger.warn(`[INSIGHTS] Could not work out ${what} for guild ${guild.id}: ${err.message}`);
      }
    };

    await attempt('activity', async () => Object.assign(own, await activity(guild)));
    await attempt('kicks and bans', async () => { own.removals = await removals(guild, own.removals); });
    await attempt('warnings', async () => { own.warnings = await warnings(client, guild); });

    own.problems = problems;
    own.updatedAt = Date.now();
    stats.guilds[guild.id] = own;
  }

  fs.mkdirSync(path.dirname(STATS_PATH), { recursive: true });
  fs.writeFileSync(`${STATS_PATH}.tmp`, JSON.stringify(stats));
  fs.renameSync(`${STATS_PATH}.tmp`, STATS_PATH);
  logger.info('[INSIGHTS] Statistics updated');
}

module.exports = { update };
