const { PermissionFlagsBits } = require('discord.js');
const moderatorRoles = require('../config/moderatorRoles.json');
const { deleteAsBot } = require('../utils/botDeletions');

// Link-only channel -> where to send people who post anything else.
const RESTRICTED_CHANNELS = new Map([
  // NCReborn server
  ['1286080675119632394', '1529058366293409914'],
  ['1299136815835648010', '1529058366293409914'],
  // Preem Edition server: #request-mods, #remove-mods -> #mods-discussions
  ['1543381381659238410', '1543381480623833138'],
  ['1543381443781197914', '1543381480623833138'],
]);

const WARNING_LIFETIME_MS = 10_000;

// Staff skip the guard: anyone with a moderator role for this guild
// (config/moderatorRoles.json) or Manage Messages.
function isStaff(message) {
  const member = message?.member;
  if (!member) return false;
  if (member.permissions?.has?.(PermissionFlagsBits.ManageMessages)) return true;
  const roles = moderatorRoles[message.guild.id] || [];
  return roles.some((id) => member.roles?.cache?.has(id));
}
const NEXUS_LINK_REGEX = /https?:\/\/(?:www\.)?nexusmods\.com\/[^\s]+/i;
const QUOTE_LINE_REGEX = /^>\s?.+/m;

function hasNexusLink(message) {
  if (NEXUS_LINK_REGEX.test(message?.content || '')) {
    return true;
  }

  for (const embed of message?.embeds || []) {
    if (
      NEXUS_LINK_REGEX.test(embed?.url || '') ||
      NEXUS_LINK_REGEX.test(embed?.description || '')
    ) {
      return true;
    }
  }

  for (const attachment of message?.attachments?.values?.() || []) {
    if (
      NEXUS_LINK_REGEX.test(attachment?.url || '') ||
      NEXUS_LINK_REGEX.test(attachment?.proxyURL || '')
    ) {
      return true;
    }
  }

  return false;
}

function isReplyOrQuote(message) {
  const isReply = Boolean(message?.reference?.messageId || message?.reference?.message_id);
  const hasQuoteLine = QUOTE_LINE_REGEX.test(message?.content || '');

  return isReply || hasQuoteLine;
}

async function handleModRequestModeration(message) {
  try {
    if (!message?.guild || message?.author?.bot || message?.webhookId) {
      return;
    }

    const discussionChannelId = RESTRICTED_CHANNELS.get(message.channelId);
    if (!discussionChannelId) {
      return;
    }

    if (isStaff(message)) {
      return;
    }

    const containsNexusLink = hasNexusLink(message);
    const replyOrQuote = isReplyOrQuote(message);

    if (containsNexusLink && !replyOrQuote) {
      return;
    }

    await deleteAsBot(message, 'Posted non-Nexus link / general chat').catch(() => null);

    const warning = await message.channel.send({
      content: `${message.author}, this channel is only for Nexus mod request/removal links (brief summary is okay). Please move discussion and replies to <#${discussionChannelId}>.`,
      allowedMentions: {
        users: [message.author.id],
      },
    }).catch(() => null);

    if (!warning) {
      return;
    }

    setTimeout(() => {
      warning.delete().catch(() => null);
    }, WARNING_LIFETIME_MS);
  } catch (error) {
    console.error('[MOD_REQUEST_GUARD] Error:', error);
  }
}

module.exports = {
  handleModRequestModeration,
};
