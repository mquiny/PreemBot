// Keeps people from pinging the Preem developers directly. A message that
// has one of their @mentions typed into it is deleted and the sender is asked
// not to. Replying to a developer's message is fine: a reply's ping is not
// part of what the person typed, so only the text of the message is checked.
// Anyone else can be pinged freely, and the staff roles below can ping the
// developers whenever they need to.

const { deleteAsBot } = require('../utils/botDeletions');

const PREEM_GUILD_ID = '1543366600525217802';

// mquiny, excel and cara.
const DEV_IDS = ['680928073587359902', '284822463781535754', '885246919423713342'];

// Preem Devs, Preem Support and Preem Helpers.
const STAFF_ROLE_IDS = ['1543373833325514832', '1543374108052426752', '1546199187132121149'];

const WARNING_LIFETIME_MS = 15_000;

// <@id> and <@!id> are how a typed @mention reaches the bot.
const DEV_MENTION = new RegExp(`<@!?(${DEV_IDS.join('|')})>`);

// Whether the message has a developer's typed @mention in it.
function typesADevPing(message) {
  return DEV_MENTION.test(message?.content || '');
}

// Staff by role. The sender's roles can be missing from an edited or partial
// message, so they're fetched; if that fails, null means "can't tell".
async function isStaff(message) {
  let member = message.member;
  if (!member?.roles?.cache) member = await message.guild.members.fetch(message.author.id).catch(() => null);
  if (!member?.roles?.cache) return null;
  return STAFF_ROLE_IDS.some((id) => member.roles.cache.has(id));
}

async function handleDevPings(message) {
  try {
    if (!message?.guild || message.guild.id !== PREEM_GUILD_ID) return false;
    if (message.author?.bot || message.webhookId) return false;
    if (!typesADevPing(message)) return false;
    // The developers and staff can ping them.
    if (DEV_IDS.includes(message.author?.id)) return false;
    // If we can't tell whether they're staff, leave the message alone.
    if ((await isStaff(message)) !== false) return false;

    await deleteAsBot(message, 'Pinged a Dev').catch(() => null);

    const warning = await message.channel.send({
      content: `${message.author}, please don't ping the Preem Devs directly. Your message has been removed. Ask your question here without pinging them and someone will get to it.`,
      // Only the person being asked can be pinged by this notice.
      allowedMentions: { users: [message.author.id] },
    }).catch(() => null);

    if (warning) {
      setTimeout(() => warning.delete().catch(() => null), WARNING_LIFETIME_MS);
    }
    return true;
  } catch (error) {
    console.error('[DEV_PING_GUARD] Error:', error);
    return false;
  }
}

module.exports = { handleDevPings, typesADevPing, DEV_IDS, STAFF_ROLE_IDS, PREEM_GUILD_ID };
