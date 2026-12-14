// services/spam/rules/duplicateContent.js
//
// Catches the same (or near-identical) message copy-pasted into several
// different channels -- the signature of commission/job scammers working
// through a server. multiChannelSpam needs 5 channels in 30s and
// channelCarpetBomb needs 3 watched channels in 20s, so a scammer who posts in
// just two channels slips past both.
//
// To avoid flagging ordinary cross-posts ("same question in #help and
// #install"), the text must also look promotional: at least one scam-signal
// category or a link. Always deleteOnly (delete + staff review, no timeout).
const { RULE_DEFAULTS } = require('../spamConfigResolver');
const { analyzeScamSignals, normalizeForComparison, similarity } = require('./scamSignals');
const scamPhrases = require('../scamPhrases');

module.exports = function duplicateContentRule(message, activity, config = {}, activityStats) {
  if (!config || config.enabled !== true || !activity?.messages) return { triggered: false };

  const ruleConfig = { ...RULE_DEFAULTS.duplicateContent, ...config };
  const content = message.content || '';
  const current = normalizeForComparison(content);
  if (current.length < Number(ruleConfig.minLength)) return { triggered: false };

  const minMessagesExempt = Number(ruleConfig.minMessagesExempt);
  if (minMessagesExempt > 0 && (activityStats?.messages ?? 0) >= minMessagesExempt) {
    return { triggered: false };
  }

  const hasLink = /https?:\/\/|discord\.gg\//i.test(content);
  if (analyzeScamSignals(content, scamPhrases.forGuild(message.guildId)).categories.length === 0 && !hasLink) {
    return { triggered: false };
  }

  const now = Date.now();
  const windowMs = Number(ruleConfig.timeWindowSeconds) * 1000;
  const minSimilarity = Number(ruleConfig.similarity);

  const matches = activity.messages.filter(msg =>
    now - msg.timestamp < windowMs &&
    (msg.id === message.id || similarity(current, normalizeForComparison(msg.content)) >= minSimilarity)
  );

  const channels = new Set(matches.map(msg => msg.channelId));
  if (channels.size < Number(ruleConfig.minChannels)) return { triggered: false };

  return {
    triggered: true,
    ruleName: 'Duplicate Cross-Channel Post',
    severity: ruleConfig.severity || 'high',
    score: 2,
    deleteOnly: true,
    evidence: matches.map(msg => ({
      messageId: msg.id,
      channelId: msg.channelId,
      content: msg.content.substring(0, 100),
      attachments: msg.attachments || []
    })),
    description: `Same promotional message posted in ${channels.size} channels within ${Math.round((now - matches[0].timestamp) / 1000)}s`
  };
};
