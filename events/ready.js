const logger = require('../utils/logger');
const revisionMonitor = require('../services/RevisionMonitor');
const cronRegistry = require('../services/CronRegistry');
const insights = require('../services/ServerInsightsService');
const streetCredService = require('../services/StreetCredService');
const { buildLeaderboardPayload } = require('../services/StreetCredSiteSnapshot');
const { dispatchStreetCredToSite } = require('../utils/siteStreetCredDispatcher');
const snapsmithService = require('../services/SnapSmithService');
const { initShowcaseWatcher } = require('../services/showcase/showcaseWatcher');
const collectionHealthService = require('../services/CollectionHealthService');
const serverStatsService = require('../services/ServerStatsService');
const guildConfigManager = require('../config/guildConfigManager');
const { getGuildChannelId } = require('../utils/guildConfig');
const { fetchRevision } = require('../utils/nexusApi');

// ⭐ SnapMaster
const snapmaster = require('../utils/snapmaster');

module.exports = {
  name: 'clientReady',
  once: true,
  async execute(client) {
    logger.info(`Logged in as ${client.user.tag}`);
    logger.info(`Loaded ${client.commands.size} commands.`);

    client.user.setActivity('/help for commands', { type: 'LISTENING' });

    try {
      await revisionMonitor.start(client);
      logger.info('[READY] Revision monitoring started');
    } catch (err) {
      logger.error('[READY] Error starting revision monitor:', err);
    }

    try {
      await serverStatsService.start(client);
      logger.info('[READY] Server stats channels started');
    } catch (err) {
      logger.error('[READY] Error starting server stats service:', err);
    }

    initShowcaseWatcher(client); // add this
    logger.info('[READY] Showcase watcher started'); // add this

    // Daily dormancy check — runs at 03:00 every day
    cronRegistry.register({
      id: 'streetcred-dormancy',
      label: 'StreetCred dormancy check',
      description: 'Marks members who have gone quiet as dormant.',
      schedule: '0 3 * * *'
    }, async () => {
      logger.info('[STREET_CRED] Running daily dormancy check…');
      for (const [, guild] of client.guilds.cache) {
        try {
          await streetCredService.runDormancyCheck(guild);
        } catch (err) {
          logger.error(`[STREET_CRED] Dormancy check failed for guild ${guild.id}: ${err.message}`);
        }
      }
    });

    // Daily SnapSmith expiration check — runs at 04:00 every day
    cronRegistry.register({
      id: 'snapsmith-expiry',
      label: 'SnapSmith expiry check',
      description: 'Removes SnapSmith roles that have run out.',
      schedule: '0 4 * * *'
    }, async () => {
      logger.info('[SNAPSMITH] Running daily expiration check…');
      for (const [, guild] of client.guilds.cache) {
        try {
          await snapsmithService.runExpirationCheck(guild);
        } catch (err) {
          logger.error(`[SNAPSMITH] Expiration check failed for guild ${guild.id}: ${err.message}`);
        }
      }
    });

    // ⭐⭐⭐ SNAPMASTER — Monthly Eligibility Report (25th @ 12:00 UTC)
    cronRegistry.register({
      id: 'snapmaster-report',
      label: 'SnapMaster monthly report',
      description: 'Posts who is eligible for SnapMaster.',
      schedule: '0 12 25 * *'
    }, async () => {
      logger.info('[SNAPMASTER] Running monthly eligibility report…');

      const ADMIN_CHANNEL = "1324990321393930240";
      const channel = client.channels.cache.get(ADMIN_CHANNEL);

      if (!channel) {
        logger.error('[SNAPMASTER] Admin channel not found.');
        return;
      }

      // Build forum posts for eligible users
      try {
        const { buildSnapmasterForum } = require('../commands/snapmaster/snapmaster-forum');
        await buildSnapmasterForum(channel.guild);
        logger.info('[SNAPMASTER] Forum posts created successfully.');
      } catch (err) {
        logger.error('[SNAPMASTER] Error creating forum posts:', err);
      }

      // Send summary to admin channel
      const eligible = snapmaster.getEligible(5);
      const all = snapmaster.getAll();

      let msg = "**📸 SnapMaster Eligibility Report**\n";
      msg += "_Monthly showcase submissions summary_\n\n";

      msg += "**Eligible Members (≥ 5 submissions):**\n";

      if (eligible.length === 0) {
        msg += "_No eligible members this month._\n\n";
      } else {
        eligible.forEach(e => {
          msg += `• <@${e.userId}> — ${e.count} submissions\n`;
        });
        msg += "\n";
      }

      msg += "**Full Submission Tally:**\n";
      for (const [userId, data] of Object.entries(all)) {
        msg += `• <@${userId}> — ${data.count}\n`;
      }

      await channel.send(msg);
      logger.info('[SNAPMASTER] Eligibility report posted.');
    });


    // ⭐⭐⭐ SNAPMASTER — Monthly Reset (1st @ 00:00 UTC)
    cronRegistry.register({
      id: 'snapmaster-reset',
      label: 'SnapMaster monthly reset',
      description: 'Starts the SnapMaster count again.',
      schedule: '0 0 1 * *'
    }, async () => {
      logger.info('[SNAPMASTER] Running monthly reset…');

      try {
        snapmaster.reset();
        logger.info('[SNAPMASTER] Monthly reset complete.');
      } catch (err) {
        logger.error('[SNAPMASTER] Monthly reset failed:', err);
      }
    });


    // Daily StreetCred site leaderboard snapshot — runs at 05:00 UTC.
    // dispatchStreetCredToSite is itself a no-op for every guild except
    // the one the site publishes for, so this loop stays harmless even
    // though it iterates every guild the bot is in.
    cronRegistry.register({
      id: 'streetcred-leaderboard',
      label: 'Website leaderboard',
      description: 'Sends the StreetCred leaderboard to the website.',
      schedule: '0 5 * * *'
    }, async () => {
      logger.info('[STREET_CRED] Running daily site leaderboard snapshot…');
      for (const [, guild] of client.guilds.cache) {
        try {
          await guild.members.fetch().catch(() => {});
          const cfg = await streetCredService.getGuildConfig(guild.id);
          const activeRows = await streetCredService.getAllActive(guild.id);
          const entries = buildLeaderboardPayload(guild, activeRows, cfg, streetCredService.getTierLabel);
          await dispatchStreetCredToSite(guild.id, entries);
        } catch (err) {
          logger.error(`[STREET_CRED] Site snapshot failed for guild ${guild.id}: ${err.message}`);
        }
      }
    });

    // Hourly collection-health batch — opt-in per guild via
    // COLLECTION_HEALTH_CHANNEL_IDS (see utils/guildConfig.js). Spreads
    // checking every mod in a collection across ~24 runs instead of one
    // sweep, so even a 900+ mod collection stays well under Nexus's API
    // rate limits. Posts a report to the configured channel once a full
    // sweep completes, then starts the next one from scratch.
    cronRegistry.register({
      id: 'collection-health',
      label: 'Collection health check',
      description: 'Checks the next batch of collection mods on Nexus.',
      schedule: '0 * * * *'
    }, async () => {
      for (const [, guild] of client.guilds.cache) {
        const reportChannelId = getGuildChannelId(guild.id, 'collectionHealth');
        if (!reportChannelId) continue; // not opted in for this guild

        const guildConfig = guildConfigManager.loadGuildConfig(guild.id);
        const checked = (guildConfig.collections || []).filter(c => c.healthCheck !== false);

        // Take down the reports of collections that have had their health
        // check switched off, or are no longer tracked.
        if (guildConfig.collections?.length) {
          await collectionHealthService.removeOtherReports(client, guild.id, checked.map(c => c.slug))
            .catch(err => logger.warn(`[COLLECTION_HEALTH] Could not remove old reports in guild ${guild.id}: ${err.message}`));
        }

        for (const collection of checked) {
          try {
            let modFiles = [];
            if (!collectionHealthService.hasActiveSweep(guild.id, collection.slug)) {
              const revisionData = await fetchRevision(
                collection.slug,
                null,
                process.env.NEXUS_API_KEY,
                process.env.APP_NAME,
                process.env.APP_VERSION
              );
              modFiles = revisionData.modFiles || [];
            }

            const result = await collectionHealthService.runBatch(guild.id, collection.slug, modFiles, {
              apiKey: process.env.NEXUS_API_KEY,
              appName: process.env.APP_NAME,
              appVersion: process.env.APP_VERSION
            });

            if (result.done) {
              // Only touch the report's actual outdated/unavailable
              // content if something a reader would care about changed --
              // otherwise a collection with nothing new would re-post a
              // full report every sweep purely because the sweep itself
              // finished again. The footer/progress still updates on
              // every tick regardless (handled by the in-progress branch
              // below on every OTHER hourly run), so a completed sweep
              // with no real changes just goes quiet until the next one.
              const signature = collectionHealthService.computeSignature(result.results);
              const ref = collectionHealthService.getReportRef(guild.id, collection.slug);

              if (ref && ref.signature === signature) {
                logger.info(`[COLLECTION_HEALTH] ${collection.display}: no change since last report, skipping`);
              } else {
                const { embed, overflow } = collectionHealthService.buildHealthReportEmbed(collection.display, result.results, {
                  checkedSoFar: result.totalMods,
                  totalMods: result.totalMods,
                  complete: true
                });

                const messageId = await collectionHealthService.postOrEditReport(client, guild.id, collection.slug, reportChannelId, embed);
                if (messageId) {
                  collectionHealthService.setReportRef(guild.id, collection.slug, {
                    channelId: reportChannelId,
                    messageId,
                    signature,
                    results: result.results,
                    totalMods: result.totalMods
                  });
                }

                await collectionHealthService.syncOverflowMessage(client, guild.id, collection.slug, collection.display, reportChannelId, overflow);
              }

              collectionHealthService.resetSweep(guild.id, collection.slug);
              logger.info(`[COLLECTION_HEALTH] Sweep complete for ${collection.display} in guild ${guild.id} (${result.totalMods} mods)`);
            } else {
              // Keep the standing report's progress footer current every
              // hour, even though the body (last completed sweep's
              // results) hasn't changed -- so watching the embed shows
              // the new sweep actually climbing rather than looking
              // frozen until it finishes.
              const ref = collectionHealthService.getReportRef(guild.id, collection.slug);
              const priorResults = ref ? ref.results || [] : [];

              const { embed } = collectionHealthService.buildHealthReportEmbed(collection.display, priorResults, {
                checkedSoFar: result.checkedSoFar,
                totalMods: result.totalMods,
                complete: false,
                firstSweep: !ref
              });

              const messageId = await collectionHealthService.postOrEditReport(client, guild.id, collection.slug, reportChannelId, embed);
              if (messageId) {
                collectionHealthService.setReportRef(guild.id, collection.slug, { channelId: reportChannelId, messageId });
              }

              logger.info(`[COLLECTION_HEALTH] ${collection.display}: ${result.checkedSoFar}/${result.totalMods} checked this sweep`);
            }
          } catch (err) {
            // err.message alone was "Received one or more errors" for an
            // AggregateError (e.g. discord.js's embed-field validation) --
            // useless for diagnosing which field/value actually failed.
            // err.errors carries the real per-item detail when present.
            const detail = Array.isArray(err.errors) ? err.errors.map((e) => e.message || e).join('; ') : null;
            logger.error(
              `[COLLECTION_HEALTH] Batch failed for ${collection.slug} in guild ${guild.id}: ${err.message}` +
                (detail ? ` | ${detail}` : '')
            );
          }
        }
      }
    });

    cronRegistry.register({
      id: 'server-statistics',
      label: 'Admin Panel statistics',
      description: "Updates the panel's activity and moderation figures.",
      schedule: '15 0 * * *'
    }, () => insights.update(client));

    // Once at startup too, so the panel has figures straight away.
    insights.update(client).catch(err => logger.warn(`[INSIGHTS] Startup update failed: ${err.message}`));
  }
};
