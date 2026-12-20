const auditLogger = require('../utils/auditLogger');
const logger = require('../utils/logger');

// Fires for each new entry in Discord's own audit log. Needs the GuildModeration
// intent and the View Audit Log permission.
module.exports = {
  name: 'guildAuditLogEntryCreate',
  async execute(entry, guild, client) {
    try {
      await auditLogger.logSettingsChange(client, entry, guild);
    } catch (error) {
      logger.error('Error logging role or server settings change:', error);
    }
  }
};
