const { SlashCommandBuilder, MessageFlags, PermissionFlagsBits } = require('discord.js');
const { PermissionChecker } = require('../../utils/permissions');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('servers')
        .setDescription('List all servers the bot is currently in')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

    async execute(interaction) {
        // Lists other servers too, so only a server admin may see it.
        if (!PermissionChecker.isAdmin(interaction.member)) {
            return interaction.reply({ content: '❌ You do not have permission to use this command.', flags: MessageFlags.Ephemeral });
        }

        const guilds = interaction.client.guilds.cache.map(
            g => `${g.name} (${g.id})`
        );

        await interaction.reply({
            content: `**Servers I'm currently in:**\n${guilds.join('\n')}`,
            flags: MessageFlags.Ephemeral
        });
    }
};
