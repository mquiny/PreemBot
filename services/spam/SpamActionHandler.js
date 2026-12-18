// services/spam/SpamActionHandler.js

const { deleteAsBot } = require('../../utils/botDeletions');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits
} = require('discord.js');

const {
  buildSpamAlertEmbed,
  buildPendingReviewEmbed,
  buildFinalActionEmbed
} = require('../../utils/embed');

const modActions = require('../../utils/modActions');
const logger = require('../../utils/logger');
const { PermissionChecker } = require('../../utils/permissions');
const moderationService = require('../ModerationService');
const spamStore = require('./spamStore');

// IMPORTANT: use live config from SpamDetector (auto‑reloads)
const spamDetector = require('./SpamDetector');

/** Emoji severity icons for triggered rule lines */
const SEVERITY_ICON = { critical: '🔴', high: '⚠️', warning: '🟡' };

const WARNING_REASON = 'Spam / unsolicited advertising (confirmed by staff)';

/** Discord rejects the whole embed if a field value goes over 1024 characters. */
function clampField(text) {
  return text.length > 1024 ? `${text.slice(0, 1021)}...` : text;
}

function isModerator(member) {
  return Boolean(member) && (
    PermissionChecker.hasModRole(member) ||
    member.permissions.has(PermissionFlagsBits.ModerateMembers)
  );
}

function isTimedOut(member) {
  return (member?.communicationDisabledUntilTimestamp || 0) > Date.now();
}

async function withTimeout(promise, timeoutMs, operationLabel = 'operation') {
  let timeoutId;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`${operationLabel} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}

// Helper function for safe member fetch with timeout
async function fetchMemberSafe(guild, userId, timeoutMs = 2000) {
  try {
    let timeoutId;
    let timedOut = false;

    const fetchPromise = guild.members.fetch(userId).catch(() => null);
    const timeoutPromise = new Promise((resolve) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        resolve(null);
      }, timeoutMs);
    });

    const result = await Promise.race([fetchPromise, timeoutPromise]);
    clearTimeout(timeoutId);
    
    if (timedOut) {
      logger.warn(`[SPAM] Member fetch timed out for user ${userId} in guild ${guild.id}`);
      return null;
    }

    return result;
  } catch (err) {
    logger.warn(`[SPAM] Member fetch error for user ${userId}: ${err.message}`);
    return null;
  }
}

/**
 * Returns the set of protected channel IDs for a guild.
 * Uses live config from spamDetector.config.
 */
function getProtectedChannelIds(guildId) {
  const cfg = spamDetector.config;
  const guildCfg = cfg.guilds?.[guildId];
  const protected_ = guildCfg?.protectedChannels || cfg.protectedChannels || {};
  return new Set(Object.values(protected_));
}

/**
 * Resolve alert channel ID for a given guild.
 * Uses live config from spamDetector.config.
 */
function getAlertChannelId(guildId) {
  const cfg = spamDetector.config;
  const guildCfg = cfg.guilds?.[guildId];
  return guildCfg?.alertChannelId || cfg.alertChannelId;
}

/**
 * Build composite key for per-guild per-user alert state.
 */
function buildAlertKey(guildId, userId) {
  return `${guildId}:${userId}`;
}

class SpamActionHandler {
  constructor(client) {
    this.client = client;

    // Per-user queue for alert sends, and clicks currently being processed.
    // The alerts themselves live in spamStore so they survive restarts.
    this.alertLocks = new Map();
    this.busy = new Set();
  }

  static getInstance(client) {
    if (!SpamActionHandler.instance) {
      SpamActionHandler.instance = new SpamActionHandler(client);
    } else if (client) {
      SpamActionHandler.instance.client = client;
    }
    return SpamActionHandler.instance;
  }

  /** The Kick button is dropped once a user has been kicked: next step is Ban. */
  buildActionRow(userId, guildId) {
    const button = (action, label, style) => new ButtonBuilder()
      .setCustomId(`spam_${action}:${userId}`)
      .setLabel(label)
      .setStyle(style);

    const buttons = [button('warn', 'Confirm Spam - Warning', ButtonStyle.Primary)];
    if (!spamStore.wasRemovedBefore(guildId, userId)) {
      buttons.push(button('kick', 'Confirm Spam - Kick', ButtonStyle.Secondary));
    }
    buttons.push(
      button('ban', 'Confirm Spam - Ban', ButtonStyle.Danger),
      button('falsePositive', 'False Positive', ButtonStyle.Success)
    );

    return new ActionRowBuilder().addComponents(...buttons);
  }

  async handleDetection(detection, message) {
    const { userId, triggeredRules, confidenceLevel, evidence, guildId } = detection;

    const alertKey = buildAlertKey(guildId, userId);

    const embed = buildSpamAlertEmbed({
      title: confidenceLevel === 'high'
        ? '🚨 Spam Detected & Actioned'
        : '⚠️ Suspicious Activity — Review Required',
      color: confidenceLevel === 'high' ? 0xFF0000 : 0xFFA500,
      avatar: message.author.displayAvatarURL({ dynamic: true }),
      fields: this.buildFields(detection, [])
    });

    // Also remembers which messages are still live, so a staff button on a
    // low-confidence alert can clean them up (nothing was auto-deleted yet).
    const alertMessage = await this.sendOrUpdateAlert(userId, embed, guildId, evidence);

    if (confidenceLevel === 'high') {
      const { actionsTaken, remaining } = await this.applyAutomaticAction(
        userId,
        message,
        triggeredRules,
        evidence,
        guildId
      );

      const alert = spamStore.getAlert(alertKey);
      if (alert) {
        alert.pendingEvidence = remaining;
        spamStore.setAlert(alertKey, alert);
      }

      const updatedEmbed = buildSpamAlertEmbed({
        title: '🚨 Spam Detected & Actioned',
        color: 0xFF0000,
        avatar: message.author.displayAvatarURL({ dynamic: true }),
        fields: this.buildFields(detection, actionsTaken)
      });

      if (alertMessage) {
        await this.markPendingReview(userId, alertMessage, updatedEmbed, guildId);
      } else {
        logger.warn(
          `[SPAM] Auto-action completed for user ${userId} in guild ${guildId}, but alert message was unavailable`
        );
      }
    }
  }

  buildFields(detection, actionsTaken = []) {
    const {
      triggeredRules,
      evidence,
      confidenceScore,
      confidenceLevel,
      activityStats,
      accountCreated,
      joinedServer,
      userId,
      userTag,
      guildId
    } = detection;

    const fields = [];

    fields.push({
      name: 'User',
      value: `${userTag || 'Unknown'}\n(${userId})`,
      inline: true
    });
    fields.push({
      name: 'Account Created',
      value: `<t:${Math.floor(accountCreated / 1000)}:R>`,
      inline: true
    });
    fields.push({
      name: 'Joined Server',
      value: `<t:${Math.floor(joinedServer / 1000)}:R>`,
      inline: true
    });

    const history = spamStore.getHistory(guildId, userId);
    if (history.length > 0) {
      const count = type => history.filter(e => e.type === type).length;
      const lines = [
        `Warnings: ${count('warning')} · Kicks: ${count('kick')} · Bans: ${count('ban')} · False positives: ${count('falsePositive')}`
      ];
      if (spamStore.wasRemovedBefore(guildId, userId)) {
        lines.push('🔴 **Removed before — next step is a ban**');
      }
      fields.push({ name: '📁 Previous Alerts', value: lines.join('\n'), inline: false });
    }

    if (activityStats) {
      fields.push({
        name: '📊 Server Activity History',
        value: [
          `💬 **Messages:** ${activityStats.messages}`,
          `🔗 **Links:** ${activityStats.links}`,
          `🖼️ **Media:** ${activityStats.media}`,
          `🕐 **First Message:** ${
            activityStats.firstMessageTimestamp
              ? `<t:${Math.floor(activityStats.firstMessageTimestamp / 1000)}:R>`
              : 'Unknown'
          }`
        ].join('\n'),
        inline: false
      });
    }

    fields.push({
      name: 'Triggered Rules',
      value: clampField(triggeredRules
        .map(rule => {
          const icon = SEVERITY_ICON[rule.severity] || '🔹';
          return `${icon} **${rule.name}**: ${rule.description}`;
        })
        .join('\n')),
      inline: false
    });

    const evidenceText = evidence
      .map((ev, i) => {
        const channelDisplay = ev.channelId
          ? `<#${ev.channelId}>`
          : 'Unknown Channel';
        const attachmentNames = (ev.attachments || [])
          .map(a => a.name || 'attachment')
          .join(', ');
        const attachLine = attachmentNames
          ? `🖇️ Attachments: ${attachmentNames}`
          : null;
        const lines = [
          `**Message ${i + 1}** (in ${channelDisplay}): ${ev.content || '[No text content]'}`
        ];
        if (attachLine) lines.push(attachLine);
        return lines.join('\n');
      })
      .join('\n\n');

    fields.push({
      name: 'Evidence',
      value: clampField(evidenceText || 'No evidence available'),
      inline: false
    });

    if (actionsTaken.length > 0) {
      fields.push({
        name: 'Actions Taken',
        value: actionsTaken.map(a => `✅ ${a}`).join('\n'),
        inline: false
      });
    }

    fields.push({
      name: 'Confidence',
      value: `📊 **Confidence:** ${confidenceLevel.charAt(0).toUpperCase() + confidenceLevel.slice(1)} (score: ${confidenceScore})`,
      inline: false
    });

    return fields;
  }

async sendOrUpdateAlert(userId, embed, guildId, evidence = []) {
  const alertKey = buildAlertKey(guildId, userId);
  const lock = this.alertLocks.get(alertKey) || Promise.resolve();

  const operation = lock
    .catch((err) => {
      logger.error(`[SPAM] Previous alert operation failed for ${alertKey}: ${err.message}`);
      return null;
    })
    .then(async () => {
      try {
        return await withTimeout(
          (async () => {
            const alertChannelId = getAlertChannelId(guildId);
            if (!alertChannelId) {
              logger.error(`[SPAM] No alertChannelId configured for guild ${guildId}`);
              return null;
            }

            const alertChannel = await this.client.channels.fetch(alertChannelId);
            const components = [this.buildActionRow(userId, guildId)];

            const openAlert = spamStore.getAlert(alertKey);
            const known = new Map((openAlert?.pendingEvidence || []).map(ev => [ev.messageId, ev]));
            for (const ev of evidence || []) {
              if (ev.channelId && ev.messageId) {
                known.set(ev.messageId, { channelId: ev.channelId, messageId: ev.messageId });
              }
            }
            const pendingEvidence = [...known.values()];

            let message = openAlert
              ? await alertChannel.messages.fetch(openAlert.messageId).catch(() => null)
              : null;

            if (message) {
              await message.edit({ embeds: [embed], components });
              logger.info(
                `[SPAM] Edited existing alert for user ${userId} in guild ${guildId} (message ${message.id})`
              );
            } else {
              message = await alertChannel.send({ embeds: [embed], components });
              logger.info(
                `[SPAM] Created new alert for user ${userId} in guild ${guildId} (message ${message.id})`
              );
            }

            spamStore.setAlert(alertKey, { messageId: message.id, pendingEvidence });
            return message;
          })(),
          5000,
          `sendOrUpdateAlert(${alertKey})`
        );
      } catch (err) {
        logger.error(`[SPAM] Error sending alert in guild ${guildId}: ${err.message}`);
        return null;
      }
    });

  this.alertLocks.set(alertKey, operation);

  operation.finally(() => {
    if (this.alertLocks.get(alertKey) === operation) {
      this.alertLocks.delete(alertKey);
    }
  });

  return operation;
}

  async applyAutomaticAction(userId, message, triggeredRules, evidence, guildId) {
    const actionsTaken = [];

    const protectedIds = getProtectedChannelIds(guildId);
    const hasUnprotectedEvidence = (evidence || []).some(
      ev => ev.channelId && !protectedIds.has(ev.channelId)
    );

    if (!hasUnprotectedEvidence) {
      logger.info(
        `[SPAM] Suppressed auto-action for user ${userId} in guild ${guildId} — all evidence is from protected channels`
      );
      actionsTaken.push('Auto-action suppressed: all triggering messages are from protected channels (pending staff review)');
      return { actionsTaken, remaining: evidence || [] };
    }

    // Rules like "Suspicious Pattern" (a keyword/phrase match on a single
    // message) are much more prone to false positives than a behavioral
    // rule -- a member innocently typing a flagged word trips the exact
    // same match a scammer's copy-pasted message does. So when EVERY
    // triggered rule is flagged deleteOnly, the automatic action stops at
    // "delete the message, alert a mod" and skips the timeout entirely.
    // A mix of a deleteOnly rule with a genuine behavioral one still gets
    // the full timeout -- that combination is real evidence, not a lone
    // keyword hit.
    const deleteOnlyAction = triggeredRules.length > 0 && triggeredRules.every(rule => rule.deleteOnly);

    if (!deleteOnlyAction) {
      try {
        const member = await fetchMemberSafe(message.guild, userId, 2000);
        if (member) {
          const timeoutSeconds = this.getTimeoutSeconds(triggeredRules);
          const hours = timeoutSeconds / 3600;
          const timeoutApplied = await modActions.timeoutUser(
            member,
            timeoutSeconds * 1000,
            'Automatic spam timeout (high confidence)'
          );
          if (timeoutApplied) {
            const timeoutExpiry = Math.floor((Date.now() + timeoutSeconds * 1000) / 1000);
            actionsTaken.push(`Timed out for ${hours} hour${hours !== 1 ? 's' : ''}`);
            actionsTaken.push(`Timeout expires <t:${timeoutExpiry}:R>`);
            logger.info(`[SPAM] Auto-timeout applied to ${member.user.tag} in guild ${guildId}`);
          }
        }
      } catch (err) {
        logger.error(`[SPAM] Error applying automatic action in guild ${guildId}: ${err.message}`);
      }
    } else {
      logger.info(
        `[SPAM] Skipped auto-timeout for user ${userId} in guild ${guildId} — deleteOnly rule(s) only, flagged for moderator review instead`
      );
    }

    const { deleted, failed } = await this.deleteSpamMessages(message.guild, evidence);
    if (deleted > 0) {
      const channelCount = new Set(
        (evidence || []).map(ev => ev.channelId).filter(Boolean)
      ).size;
      actionsTaken.push(
        `Deleted ${deleted} message${deleted !== 1 ? 's' : ''} across ${channelCount} channel${channelCount !== 1 ? 's' : ''}`
      );
    }

    if (deleteOnlyAction) {
      actionsTaken.push('No timeout applied — message-only match, flagged for moderator review');
    }

    return { actionsTaken, remaining: failed };
  }

  /**
   * @returns {Promise<{deleted:number, failed:object[]}>} `failed` holds the
   * messages that are still up. A message that is already gone counts as neither.
   */
  async deleteSpamMessages(guild, evidence) {
    let deleted = 0;
    const failed = [];
    const UNKNOWN = new Set([10003, 10008]); // Unknown Channel / Unknown Message

    for (const ev of evidence || []) {
      const { channelId, messageId } = ev;
      if (!channelId || !messageId) {
        logger.warn(`[SPAM][DELETE] Skipping evidence entry — missing channelId or messageId`);
        continue;
      }

      try {
        const channel = guild.channels.cache.get(channelId)
          || await this.client.channels.fetch(channelId);
        const msg = channel.messages.cache.get(messageId)
          || await channel.messages.fetch(messageId);

        await deleteAsBot(msg, 'Spam detected');
        deleted++;
        logger.info(
          `[SPAM][DELETE] Deleted message: channelId=${channelId}, messageId=${messageId}`
        );
      } catch (err) {
        if (UNKNOWN.has(err.code)) continue;
        failed.push(ev);
        logger.error(
          `[SPAM][DELETE] Failed to delete message: channelId=${channelId}, messageId=${messageId} — ${err.message}`
        );
      }
    }

    return { deleted, failed };
  }

  getTimeoutSeconds(triggeredRules) {
    const cfg = spamDetector.config;
    for (const rule of triggeredRules) {
      const ruleKey = rule.name.replace(/ /g, '');
      const ruleCfg = cfg.rules[ruleKey];
      if (ruleCfg?.timeoutSeconds) return ruleCfg.timeoutSeconds;
    }
    return cfg.defaultTimeoutSeconds;
  }

  async markPendingReview(userId, alertMessage, updatedEmbed, guildId) {
    try {
      const pendingEmbed = buildPendingReviewEmbed({ originalEmbed: updatedEmbed });
      const components = [this.buildActionRow(userId, guildId)];

      await alertMessage.edit({ embeds: [pendingEmbed], components });

      logger.info(
        `[SPAM] Alert for ${userId} in guild ${guildId} updated to Pending Staff Review`
      );
    } catch (err) {
      logger.error(`[SPAM] Error marking alert as pending in guild ${guildId}: ${err.message}`);
    }
  }

  async lockAlert(userId, alertMessage, actionDescription, moderator, guildId) {
    // Forget the open alert first, so a repeat offence raises a fresh one, and
    // drop the recent-message window so it can't re-trigger on these messages.
    spamStore.deleteAlert(buildAlertKey(guildId, userId));
    spamDetector.resetUserState(guildId, userId);

    try {
      const finalEmbed = buildFinalActionEmbed({
        originalEmbed: alertMessage.embeds[0],
        actionDescription,
        moderatorTag: moderator.tag,
        moderatorId: moderator.id
      });

      await alertMessage.edit({ embeds: [finalEmbed], components: [] });

      logger.info(
        `[SPAM] Alert for ${userId} in guild ${guildId} locked/resolved by ${moderator.tag}`
      );
    } catch (err) {
      logger.error(`[SPAM] Error locking alert in guild ${guildId}: ${err.message}`);
    }
  }

  async sendWarning(guild, userId, moderator) {
    const { totalWarnings } = moderationService.addWarning(userId, moderator.id, WARNING_REASON, guild.id);
    try {
      const user = await this.client.users.fetch(userId);
      await user.send(
        `⚠️ You have received a warning in **${guild.name}**.\nReason: ${WARNING_REASON}\nTotal warnings: ${totalWarnings}`
      );
      return `Warning ${totalWarnings} recorded and sent by DM`;
    } catch (err) {
      logger.warn(`[SPAM] Could not DM warning to ${userId}: ${err.message}`);
      return `Warning ${totalWarnings} recorded, but the DM could not be delivered`;
    }
  }

  /**
   * Carry out one button's action.
   * @returns {Promise<{ok:boolean, text:string}>} ok=false leaves the alert open.
   */
  async applyStaffAction(action, interaction, userId, alert) {
    const { guild, user: moderator } = interaction;
    const notes = [];

    let member = null;
    try {
      member = await guild.members.fetch(userId);
    } catch (err) {
      if (err.code !== 10007) { // Unknown Member = they left
        return { ok: false, text: `Could not look up the user: ${err.message}. Nothing was done.` };
      }
    }

    if (action === 'spam_falsePositive') {
      if (isTimedOut(member)) {
        if (!await modActions.removeTimeout(member, 'Marked as false positive')) {
          return { ok: false, text: 'Could not remove the timeout (check the bot\'s permissions and role position).' };
        }
        notes.push('timeout removed');
      } else {
        notes.push('no timeout to remove');
      }
      spamStore.addHistory(guild.id, userId, 'falsePositive', moderator.id);
      return { ok: true, text: `Marked as false positive — ${notes.join(', ')}` };
    }

    const { deleted, failed } = await this.deleteSpamMessages(guild, alert.pendingEvidence);
    alert.pendingEvidence = failed;
    spamStore.setAlert(buildAlertKey(guild.id, userId), alert);
    if (deleted > 0) notes.push(`deleted ${deleted} message${deleted !== 1 ? 's' : ''}`);
    if (failed.length > 0) notes.push(`⚠️ ${failed.length} message(s) could NOT be deleted`);
    const cleanup = notes.length > 0 ? ` (${notes.join(', ')})` : '';
    const reason = `Spam — confirmed by ${moderator.tag}`;

    if (action === 'spam_warn') {
      const warning = await this.sendWarning(guild, userId, moderator);
      spamStore.addHistory(guild.id, userId, 'warning', moderator.id);
      const timeout = isTimedOut(member) ? '. Existing timeout left in place' : '';
      return { ok: true, text: `Confirmed spam — ${warning}${cleanup}${timeout}` };
    }

    if (action === 'spam_kick') {
      if (!member) {
        return { ok: false, text: `Not kicked: the user is no longer in the server${cleanup}. Ban or warn instead.` };
      }
      if (!await modActions.kickUser(member, reason)) {
        return { ok: false, text: `KICK FAILED${cleanup}. Check the bot's Kick Members permission and role position.` };
      }
      spamStore.addHistory(guild.id, userId, 'kick', moderator.id);
      return { ok: true, text: `Confirmed spam — user kicked${cleanup}` };
    }

    if (!await modActions.banUser(guild, userId, reason)) {
      return { ok: false, text: `BAN FAILED${cleanup}. Check the bot's Ban Members permission and role position.` };
    }
    spamStore.addHistory(guild.id, userId, 'ban', moderator.id);
    return { ok: true, text: `Confirmed spam — user banned${cleanup}` };
  }

  async handleInteraction(interaction) {
    const [action, userId] = interaction.customId.split(':');
    const guildId = interaction.guildId;
    const alertKey = buildAlertKey(guildId, userId);
    const ephemeral = content => interaction.reply({ content, flags: MessageFlags.Ephemeral });

    try {
      if (!isModerator(interaction.member)) {
        return await ephemeral('Only moderators can resolve spam alerts.');
      }
      if (!['spam_warn', 'spam_kick', 'spam_ban', 'spam_falsePositive'].includes(action)) {
        return await ephemeral('That button is from an older version of the bot and no longer works.');
      }

      const alert = spamStore.getAlert(alertKey);
      if (!alert || alert.messageId !== interaction.message.id) {
        return await ephemeral('This alert is already resolved.');
      }
      if (action === 'spam_kick' && spamStore.wasRemovedBefore(guildId, userId)) {
        return await ephemeral('This user has been removed before. Use Confirm Spam - Ban.');
      }
      if (this.busy.has(alertKey)) {
        return await ephemeral('Another action on this alert is still running.');
      }

      this.busy.add(alertKey);
      try {
        // Deletes plus a kick/ban can take longer than Discord's 3 second limit.
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const { ok, text } = await this.applyStaffAction(action, interaction, userId, alert);
        if (ok) {
          await this.lockAlert(userId, interaction.message, text, interaction.user, guildId);
        }

        await interaction.editReply({ content: ok ? `✅ ${text}` : `❌ ${text}\nThe alert is still open.` });
        logger.info(
          `[SPAM] ${action} by ${interaction.user.tag} in guild ${guildId} for user ${userId}: ${text}`
        );
      } finally {
        this.busy.delete(alertKey);
      }
    } catch (err) {
      logger.error(`[SPAM] Error handling interaction: ${err.stack || err.message}`);
      const content = '❌ An error occurred while processing your action.';
      await (interaction.deferred
        ? interaction.editReply({ content })
        : ephemeral(content)
      ).catch(() => {});
    }
  }

  resetUserState(guildId, userId) {
    const alertKey = buildAlertKey(guildId, userId);
    spamStore.deleteAlert(alertKey);
    this.alertLocks.delete(alertKey);
    logger.info(`[SPAM] State reset for user ${userId} in guild ${guildId}`);
  }

  resetAllState() {
    const count = spamStore.clearAlerts();
    this.alertLocks.clear();
    logger.info(`[SPAM] State reset for all users (${count} entries cleared)`);
    return count;
  }
}

SpamActionHandler.instance = null;

module.exports = SpamActionHandler;
