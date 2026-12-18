// Remembers the messages the bot deletes itself, and why, so the audit log can
// say "PreemBot" and give the reason. Discord's own audit log doesn't record a
// bot deleting someone's message, so without this it shows up as a
// self-delete.

const REMEMBER_MS = 60_000;

// messageId -> { reason, until }
const deletions = new Map();

function forgetOld() {
  const now = Date.now();
  for (const [id, entry] of deletions) {
    if (entry.until < now) deletions.delete(id);
  }
}

// Note that the bot is about to delete this message.
function markBotDeletion(messageId, reason) {
  forgetOld();
  deletions.set(String(messageId), { reason, until: Date.now() + REMEMBER_MS });
}

// The reason if the bot deleted this message, once. Otherwise undefined.
function takeBotDeletion(messageId) {
  const entry = deletions.get(String(messageId));
  if (!entry) return undefined;
  deletions.delete(String(messageId));
  return entry.reason;
}

// Deletes a message as the bot and records why. If Discord refuses, nothing is
// left recorded, so a later delete by someone else isn't blamed on the bot.
async function deleteAsBot(message, reason) {
  markBotDeletion(message.id, reason);
  try {
    return await message.delete();
  } catch (error) {
    deletions.delete(String(message.id));
    throw error;
  }
}

module.exports = { markBotDeletion, takeBotDeletion, deleteAsBot };
