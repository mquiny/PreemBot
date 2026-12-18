const { SlashCommandBuilder, EmbedBuilder, InteractionContextType, MessageFlags } = require('discord.js');

// The one command registered globally (see `global` below and utils/commandSync.js).
// It is what gives the bot's profile its "Supports Commands" badge. It is
// harmless in any server the bot is in, so it says nothing server-specific.
module.exports = {
  global: true,
  data: new SlashCommandBuilder()
    .setName('about')
    .setDescription('About this bot and where to find the Preem Team')
    .setContexts(InteractionContextType.Guild),
  async execute(interaction) {
    const embed = new EmbedBuilder()
      .setColor(0x00f0ff)
      .setTitle('Preem Team')
      .setDescription('This bot is made by the Preem Team, the crew behind the Preem Edition Cyberpunk 2077 collection.')
      .addFields(
        { name: 'Website and guides', value: '[preem.team](https://preem.team)' },
        { name: 'Discord', value: '[Join the Preem Team Discord](https://discord.gg/QvYzYZFmnE)' },
        { name: 'The collection', value: '[Preem Edition on Nexus Mods](https://www.nexusmods.com/games/cyberpunk2077/collections/buqwx3)' },
      );
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  },
};
