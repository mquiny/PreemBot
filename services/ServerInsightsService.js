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
const KEEP_MONTHS = 24;
const TOP_PEOPLE = 10;
const TOP_DAY_CHANNELS = 5;
const PERIODS = [['day', 1], ['week', 7], ['month', 30], ['quarter', 91], ['half', 183], ['year', 365]];

function readStats() {
  try {
    return JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn(`[INSIGHTS] Could not read the last figures: ${err.message}`);
    return { guilds: {} };
  }
}

const dateOf = time => new Date(time).toISOString().slice(0, 10);

/** Everyone in the server now, or null if Discord won't say. */
async function currentMembers(guild) {
  try {
    return await guild.members.fetch();
  } catch (err) {
    logger.warn(`[INSIGHTS] Could not list members for guild ${guild.id}: ${err.message}`);
    return null;
  }
}

/** How many of today's members joined on each date. Leavers aren't counted. */
function joinsByDate(members) {
  const joins = new Map();
  for (const member of members?.values() || []) {
    if (member.user.bot || !member.joinedTimestamp) continue;
    const date = dateOf(member.joinedTimestamp);
    joins.set(date, (joins.get(date) || 0) + 1);
  }
  return joins;
}

/** A user's name by ID, looking each one up only once. */
function namer(guild, members) {
  const found = new Map();
  return async id => {
    if (!found.has(id)) {
      const name = members?.get(id)?.displayName
        || (await guild.client.users.fetch(id).catch(() => null))?.username
        || 'unknown user';
      found.set(id, name);
    }
    return found.get(id);
  };
}

async function people(rows, nameOf) {
  const out = [];
  for (const row of rows) out.push({ name: await nameOf(row.user_id), messages: Number(row.messages) });
  return out;
}

const channelName = (guild, id) => guild.channels.cache.get(id)?.name || 'deleted channel';

/** The first `most` rows for each date, from rows already sorted busiest first. */
function topByDate(rows, most) {
  const byDate = new Map();
  for (const row of rows) {
    const list = byDate.get(row.date) || [];
    if (list.length < most) byDate.set(row.date, [...list, row]);
  }
  return byDate;
}

/** Active members, messages, busiest channels and people between two moments. */
async function between(pool, guild, from, to, nameOf) {
  const [[totals]] = await pool.execute(
    `SELECT COUNT(DISTINCT user_id) AS users, COUNT(*) AS messages
       FROM message_analytics WHERE guild_id = ? AND created_at >= ? AND created_at < ?`,
    [guild.id, from, to]
  );
  const [channels] = await pool.execute(
    `SELECT channel_id, COUNT(*) AS messages, COUNT(DISTINCT user_id) AS users
       FROM message_analytics WHERE guild_id = ? AND created_at >= ? AND created_at < ?
      GROUP BY channel_id ORDER BY messages DESC LIMIT 10`,
    [guild.id, from, to]
  );
  const [members] = await pool.execute(
    `SELECT user_id, COUNT(*) AS messages
       FROM message_analytics WHERE guild_id = ? AND created_at >= ? AND created_at < ?
      GROUP BY user_id ORDER BY messages DESC LIMIT ${TOP_PEOPLE}`,
    [guild.id, from, to]
  );
  return {
    people: await people(members, nameOf),
    activeMembers: Number(totals.users),
    messages: Number(totals.messages),
    channels: channels.map(row => ({
      name: channelName(guild, row.channel_id),
      messages: Number(row.messages),
      members: Number(row.users)
    }))
  };
}

async function activity(guild) {
  const pool = await getPool();
  const now = new Date();
  const members = await currentMembers(guild);
  const joins = joinsByDate(members);
  const nameOf = namer(guild, members);

  const periods = {};
  for (const [key, days] of PERIODS) {
    periods[key] = await between(pool, guild, new Date(now - days * DAY), now, nameOf);
  }

  // Month by month (UTC), newest first, back to the first message on record.
  const [[first]] = await pool.execute(
    "SELECT DATE_FORMAT(MIN(created_at), '%Y-%m-%d') AS date FROM message_analytics WHERE guild_id = ?",
    [guild.id]
  );
  const since = first?.date || now.toISOString().slice(0, 10);
  const monthStart = back => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));

  const [rows] = await pool.execute(
    `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS date, COUNT(DISTINCT user_id) AS users, COUNT(*) AS messages
       FROM message_analytics
      WHERE guild_id = ? AND created_at >= ?
      GROUP BY date`,
    [guild.id, monthStart(KEEP_MONTHS - 1)]
  );
  const byDate = new Map(rows.map(row => [row.date, row]));

  // Who and where, for each day.
  const [userRows] = await pool.execute(
    `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS date, user_id, COUNT(*) AS messages
       FROM message_analytics
      WHERE guild_id = ? AND created_at >= ?
      GROUP BY date, user_id ORDER BY messages DESC`,
    [guild.id, monthStart(KEEP_MONTHS - 1)]
  );
  const [channelRows] = await pool.execute(
    `SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS date, channel_id, COUNT(*) AS messages, COUNT(DISTINCT user_id) AS users
       FROM message_analytics
      WHERE guild_id = ? AND created_at >= ?
      GROUP BY date, channel_id ORDER BY messages DESC`,
    [guild.id, monthStart(KEEP_MONTHS - 1)]
  );
  const dayPeople = topByDate(userRows, TOP_PEOPLE);
  const dayChannels = topByDate(channelRows, TOP_DAY_CHANNELS);

  const months = [];
  for (let back = 0; back < KEEP_MONTHS; back++) {
    const from = monthStart(back);
    const month = from.toISOString().slice(0, 7);
    if (month < since.slice(0, 7)) break;

    // Every day so far, including ones with nothing in them.
    const days = [];
    for (let day = new Date(from); day < monthStart(back - 1) && day <= now; day = new Date(+day + DAY)) {
      const date = dateOf(day);
      const found = byDate.get(date);
      days.push({
        activeMembers: Number(found?.users || 0),
        messages: Number(found?.messages || 0),
        ...(members && { newMembers: joins.get(date) || 0 }),
        people: await people(dayPeople.get(date) || [], nameOf),
        channels: (dayChannels.get(date) || []).map(row => ({
          name: channelName(guild, row.channel_id),
          messages: Number(row.messages),
          members: Number(row.users)
        }))
      });
    }
    months.push({
      month,
      ...(await between(pool, guild, from, monthStart(back - 1), nameOf)),
      // The whole month, including any days before messages were recorded.
      ...(members && { newMembers: [...joins].reduce((sum, [date, n]) => sum + (date.startsWith(month) ? n : 0), 0) }),
      days
    });
  }

  return { periods, months, since };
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
    delete own.daily; // replaced by months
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
