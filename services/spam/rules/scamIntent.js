// services/spam/rules/scamIntent.js
//
// Scores the CONTENT of a single message for scam-solicitation language (the
// "open for commissions, DM me" art/mod commission scam, fake job offers,
// off-platform payment lures). See scamSignals.js for the signal categories.
//
// Fires only when at least `minCategories` independent signal categories
// match, then maps the weighted score to a severity so it feeds the normal
// confidence system in SpamDetector (critical=3, high=2, warning=1 against the
// confidenceThreshold of 3):
//   - warningScore..highScore-1  -> warning  (1) -> low confidence: alert only
//   - highScore..criticalScore-1 -> high     (2) -> low alone; reaches the auto-
//                                                  delete threshold when combined
//                                                  with another rule (e.g. the
//                                                  same pitch cross-posted)
//   - criticalScore+             -> critical (3) -> auto-delete + staff alert
//
// Always deleteOnly: a wording match can be wrong, so the automatic action is
// capped at "delete + ask staff to confirm / ban", never a timeout.
const { RULE_DEFAULTS } = require('../spamConfigResolver');
const { analyzeScamSignals } = require('./scamSignals');
const scamPhrases = require('../scamPhrases');

module.exports = function scamIntentRule(message, config = {}, activityStats) {
  if (!config || config.enabled !== true) return { triggered: false };

  const ruleConfig = { ...RULE_DEFAULTS.scamIntent, ...config };
  const content = message.content || '';
  if (!content.trim()) return { triggered: false };

  if (Array.isArray(ruleConfig.excludeChannels) && ruleConfig.excludeChannels.includes(message.channelId)) {
    return { triggered: false };
  }

  // Trust members with a long history here (0 disables the exemption).
  const minMessagesExempt = Number(ruleConfig.minMessagesExempt);
  const messageCount = activityStats?.messages ?? 0;
  if (minMessagesExempt > 0 && messageCount >= minMessagesExempt) {
    return { triggered: false };
  }

  const { score: baseScore, categories } = analyzeScamSignals(content, scamPhrases.forGuild(message.guildId));
  if (categories.length < Number(ruleConfig.minCategories)) return { triggered: false };

  // A near-empty history makes an unsolicited pitch more suspicious.
  const lowHistory = messageCount > 0 && messageCount <= Number(ruleConfig.lowHistoryMessages);
  const score = baseScore + (lowHistory ? 1 : 0);

  if (score < Number(ruleConfig.warningScore)) return { triggered: false };

  let severity = 'warning';
  let points = 1;
  if (score >= Number(ruleConfig.criticalScore)) { severity = 'critical'; points = 3; }
  else if (score >= Number(ruleConfig.highScore)) { severity = 'high'; points = 2; }

  const signalLines = categories.map(c => `${c.label} ("${c.match}")`);
  if (lowHistory) signalLines.push(`Very little history in this server (${messageCount} message${messageCount === 1 ? '' : 's'})`);

  return {
    triggered: true,
    ruleName: 'Scam Solicitation',
    severity,
    score: points,
    deleteOnly: true,
    evidence: [{
      messageId: message.id,
      channelId: message.channelId,
      content: content.substring(0, 100),
      attachments: Array.from(message.attachments?.values?.() || []).map(a => ({ url: a.url, name: a.name }))
    }],
    description: `Scam-pitch score ${score} — ${signalLines.join('; ')}`
  };
};
