// services/spam/rules/scamSignals.js
//
// Shared content analysis for the scam-solicitation rules (scamIntent.js and
// duplicateContent.js). Looks at WHAT a message says rather than how often it
// is posted: the classic "open for commissions, DM me" / "I'm hiring modders,
// paid work, message me on Telegram" pitch that is almost always a scam
// (commission-fraud, fake job offers, off-platform payment lures).
//
// The message is broken into signal CATEGORIES, each worth a weight and
// counted once no matter how many phrases in that category match. One
// category on its own is weak (plenty of honest members write "DM me") so the
// scoring rule requires several independent categories before it fires.

const SIGNALS = [
  {
    key: 'broadcastGreeting',
    label: 'Broadcast greeting to the whole server',
    weight: 1,
    examples: ['hello everyone', 'hi guys', 'attention all'],
    patterns: [
      /^\W*(?:hey|hi|hello|hola|greetings|good (?:day|morning|evening))[\s,!.-]*(?:everyone|everybody|guys|all|folks|there|community|friends)\b/i,
      /\battention (?:everyone|all|members)\b/i
    ]
  },
  {
    key: 'servicesOffer',
    label: 'Advertises paid services / commissions',
    weight: 2,
    examples: ["i'm a freelance artist", 'commissions open', 'for hire', 'i do art commissions'],
    patterns: [
      // Self-introduction as a creator for hire: "I'm a freelance digital artist"
      /\bi(?:'m| am)\s+(?:also\s+|currently\s+)?(?:(?:a|an)\s+(?:[\w-]+\s+){0,2}?)?(?:freelance(?:r)?|freelancing|commission[- ]based)\b/i,
      /\bi(?:'m| am)\s+(?:a|an)\s+(?:professional\s+)(?:[\w-]+\s+){0,2}?(?:artist|designer|illustrator|animator|modell?er)\b/i,
      /\bi\s+(?:also\s+)?(?:do|offer|take)\s+(?:(?!not\b|n't\b)[\w-]+\s+){0,2}?commissions?\b/i,
      /\b(?:open|available|taking|accepting)\s+(?:for|to)?\s*(?:new\s+)?(?:commissions?|requests?|hire|work|projects?|clients?)\b/i,
      /\bcommissions?\s+(?:are\s+)?(?:open|available)\b/i,
      /\bfor hire\b/i,
      /\bif (?:anyone|anybody|any of you|you|someone)\b[^.!?\n]{0,40}\bneeds?\b[^.!?\n]{0,60}\b(?:modder|artist|designer|developer|dev|animator|editor|programmer|3d|texture|modeler|skin)s?\b/i,
      /\bi(?:'m| am| can| will)\b[^.!?\n]{0,40}\b(?:modder|artist|designer|developer|animator|commissioner)\b[^.!?\n]{0,60}\b(?:for you|any kind of work|any work|your (?:project|mod|needs))\b/i,
      /\b(?:any|all) (?:kind|type)s? of (?:work|commissions?|projects?|jobs?)\b/i
    ]
  },
  {
    key: 'hiringLure',
    label: 'Job / paid-opportunity lure',
    weight: 2,
    examples: ['we are hiring', 'paid work', 'job offer', 'quick money'],
    patterns: [
      /\b(?:we(?:'re| are)|i(?:'m| am)) (?:currently )?(?:hiring|recruiting)\b/i,
      /\b(?:paid|high[- ]paying|well[- ]paid) (?:work|job|project|position|opportunity|gig|commission)s?\b/i,
      /\b(?:job|work|commission|business) (?:offer|opportunity)\b/i,
      /\bearn \$?\d+/i,
      /\bquick (?:cash|money)\b/i
    ]
  },
  {
    key: 'dmSolicit',
    label: 'Asks people to DM / contact them privately',
    weight: 2,
    examples: ['dm me', 'message me', 'feel free to contact', 'my dms are open'],
    patterns: [
      /\b(?:dm|pm|message|text|inbox|contact|msg)\s+me\b/i,
      /\bsend me a (?:dm|pm|message|msg)\b/i,
      /\b(?:hit me up|reach out to me|slide into my dms?|my dms? (?:are|is) open|check (?:your|my) dms?|dm for (?:info|details|price|prices|rates))\b/i,
      /\bfeel free to (?:dm|message|contact|pm)\b/i
    ]
  },
  {
    key: 'offPlatform',
    label: 'Moves the conversation off Discord',
    weight: 2,
    examples: ['telegram', 'whatsapp', 'add me on', 'email me'],
    patterns: [
      /\b(?:telegram|whatsapp|signal|skype|wickr|kik)\b/i,
      /\b(?:t\.me|wa\.me)\//i,
      /\badd me on\b/i,
      /\b(?:email|e-mail|mail) me\b/i,
      /\b[a-z0-9._%+-]+@(?:gmail|outlook|hotmail|yahoo|proton(?:mail)?)\.[a-z]{2,}\b/i
    ]
  },
  {
    key: 'paymentLure',
    label: 'Mentions payment methods / money',
    weight: 1,
    examples: ['paypal', 'cashapp', 'gift cards', 'usdt', 'budget is $50'],
    patterns: [
      /\b(?:paypal|cash ?app|venmo|zelle|western union|wire transfer|gift ?cards?|bitcoin|btc|ethereum|usdt)\b/i,
      /\b(?:upfront|up-front|deposit) (?:payment|fee)?\b/i,
      /\b(?:budget|pay(?:ing)?) (?:is |of |up to )?(?:\$|€|£)\s?\d+/i,
      /(?:\$|€|£)\s?\d{2,}\s*(?:\/|per|an?)\s*(?:hr|hour|day|week|project|model|mod)\b/i
    ]
  },
  {
    key: 'portfolioLure',
    label: 'Points to a portfolio / profile',
    weight: 1,
    examples: ['check my portfolio', 'see my work', 'my portfolio'],
    patterns: [
      /\b(?:check|see|view|look at)\s+(?:out\s+)?my\s+(?:portfolio|work|profile|artstation|gallery|previous work)\b/i,
      /\bmy portfolio\b/i
    ]
  }
];

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const straighten = text => String(text || '').replace(/[\u2018\u2019]/g, "'");

/** A typed phrase as a whole-word, any-case match. */
function phrasePattern(phrase, flags = 'i') {
  const words = straighten(phrase).trim().split(/\s+/).map(escape).join('\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}])${words}(?![\\p{L}\\p{N}])`, `${flags}u`);
}

/**
 * @param {string} content raw message text
 * @param {object} [overrides] per category: { builtin, extra, ignore } (see scamPhrases.js)
 * @returns {{score:number, categories:Array<{key:string,label:string,weight:number,match:string}>}}
 */
function analyzeScamSignals(content, overrides = {}) {
  // Phones type curly apostrophes, which the patterns below don't match.
  const text = straighten(content);
  if (!text.trim()) return { score: 0, categories: [] };

  const categories = [];
  for (const signal of SIGNALS) {
    const own = overrides[signal.key] || {};
    // "Never count" phrases are blanked out before this category is checked.
    const searched = (own.ignore || []).reduce((rest, phrase) => rest.replace(phrasePattern(phrase, 'gi'), ' | '), text);
    const patterns = [
      ...(own.builtin === false ? [] : signal.patterns),
      ...(own.extra || []).map(phrase => phrasePattern(phrase))
    ];
    for (const pattern of patterns) {
      const m = searched.match(pattern);
      if (m) {
        categories.push({
          key: signal.key,
          label: signal.label,
          weight: signal.weight,
          match: m[0].trim().slice(0, 60)
        });
        break;
      }
    }
  }

  return {
    score: categories.reduce((sum, c) => sum + c.weight, 0),
    categories
  };
}

/** Lowercase, strip punctuation/emoji, collapse whitespace -- for duplicate comparison. */
function normalizeForComparison(content) {
  return String(content || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' url ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Token-set Jaccard similarity of two normalized strings (0..1). */
function similarity(a, b) {
  if (a === b) return 1;
  const setA = new Set(a.split(' '));
  const setB = new Set(b.split(' '));
  if (setA.size === 0 || setB.size === 0) return 0;
  let shared = 0;
  for (const token of setA) if (setB.has(token)) shared++;
  return shared / (setA.size + setB.size - shared);
}

module.exports = { SIGNALS, analyzeScamSignals, normalizeForComparison, similarity };
