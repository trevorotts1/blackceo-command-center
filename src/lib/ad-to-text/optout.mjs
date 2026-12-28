// Opt-outs. The same rule as Skill 87 crm/inbound.py: change both, and the shared
// tests/fixtures/ad-to-text-optout-examples.json, together.
// The text is lower-cased, accents and invisible characters removed, apostrophes straightened
// and spaces collapsed. It opts out when
//   1. the whole text is an opt-out word, or one clause of it is "stop" or "unsubscribe";
//   2. it starts with stop, unsubscribe, cancel, end or quit, except the listed everyday uses;
//   3. a clause holds a request aimed at us (ANYWHERE, SPANISH), or starts with one (OPENING);
//   4. the whole text, spelling evened out and filler dropped, is nothing but a way of saying stop (PLAIN).
// A question about stopping is not a request to stop; "can you stop texting me?" is. A text that stays
// unclear is not recorded: the bot asks. English and Spanish only.
const STOP = '(?:sto+p+|stp|sotp)';
const STRONG = `(?:${STOP}(?: ?all)?|unsubscribe|unsuscribe|unsubcribe|unsubscibe|unsub)`;
const ALONE = new RegExp(`^(?:${STRONG}|(?:cancel|end)(?: all)?|quit|opt ?out|remove|alto|basta|para|parar|detener|baja|cancelar)$`);
const CLAUSE = new RegExp(`^(?:${STRONG})$`);
const FILLER = /\b(?:thank you|por favor|please|pls|plz|porfa|gracias|thanks|ok|okay|hey|hi|yes|now|just)\b/g;
const START = new RegExp(`^(?:${STRONG}\\b(?! (?:by|over|in(?! (?:the )?future)|at(?! once)|asking|saying|being|smoking|drinking)\\b)`
  + '|(?<soft>cancel\\b(?! (?:(?:my|the|that|our) (?:appointment|appt|booking|meeting|reservation|order|class|session'
  + '|call|visit)|and (?:re)?(?:book|schedule)|anytime|any time)\\b)'
  + '|end\\b(?!-| (?:of (?:the )?(?:day|week|month|year)|result|goal|up|time|date)\\b)'
  + '|quit\\b(?! (?:(?:my|the) job|smoking|drinking|vaping|working)\\b)))');

const QUIT = `(?:${STOP}|quit)`;
const VERB = '(?:text(?:ing|in)?|txt(?:ing|in)?|texing|messag(?:e|ing|in)|messege|msg(?:ing|in)?|contact(?:ing)?)';
const ME = '(?:me|us|this number|my (?:number|phone|cell))';
const MSGS = '(?:texts|text messages|messages|msgs|sms)';
const SOME = '(?: (?:these|the|this|all|any|your|my|more))*';
const END = '(?=$| please\\b| pls\\b| thanks\\b| ok\\b)';
// Words in front of a request. "can you ..." makes it a question, which must hold nothing but the request.
const LEAD = new RegExp('^(?:(?:please|pls|plz|kindly|ok|okay|hey|hi|yes|yeah|now|just|and|so|also|omg|wtf|seriously|dude|man|thanks'
  + '|thank you|por favor|porfa|ya'
  + '|i (?:already )?(?:said|told (?:you|u)(?: to)?|asked (?:you|u) to)(?! not\\b)'
  + "|i (?:want|need|would like) (?:you|u) to|i'?m asking (?:you|u) to|(?:you|u) (?:need|have|got) to"
  + "|why (?:don'?t|can'?t|won'?t) (?:you|u)|(?:can|could|will|would) (?:you|u)|puedes|pueden|podrias|podrian)"
  + '(?: |$))*');
const ASKING = /\b(?:(?:can|could|will|would) (?:you|u)|puedes|pueden|podrias|podrian)\b/;
const HYPOTHETICAL = new RegExp('^(?:how|if|when|what if|can i|could i|may i|should i|do i|do you|does|did|is|are|am i'
  + '|will|would(?! like)|puedo|como|cuando|se puede)\\b');
const TRAIL = /^(?: (?:please|pls|plz|now|again|anymore|any more|ever|ok|okay|thanks|thank you|already|por favor))*$/;

const any = (...patterns) => `\\b(?:${patterns.join('|')})(?!\\w)`;

const ANYWHERE = new RegExp(any(
  `${QUIT} ${VERB} ${ME}`,
  `${QUIT} sending (?:me|us)${SOME}(?: (?:${MSGS}|stuff|things))?`,
  `${QUIT} (?:sending )?(?:these|your) (?:${MSGS}|stuff)`,
  `(?:you|u|just) ${QUIT} (?:texting|textin|txting|messaging|contacting)(?=$)`,
  `(?:please|pls|plz) ${STOP}(?=$)`,
  'i (?:already )?(?:said|told (?:you|u)(?: to)?) stop',
  'leave me alone',
  '(?:lose|delete|forget) my number',
  '(?:take|remove) (?:me|my number) (?:off|from) (?:of )?(?:your|the|this|these) (?:\\w+ )?(?:list|texts|messages)',
  '(?:remove me|take me off)(?=$| please$| pls$)',
  'opt me out',
  `(?:do not|don'?t|never) ${VERB} ${ME} (?:ever )?(?:again|anymore|any more)`,
), 'g');
const SPANISH = new RegExp(any(
  'no me (?:escribas?|escriban|mandes?|manden|envies?|envien|contactes?|contacten|molestes?|molesten|textees?|texteen)'
    + '(?=$| mas\\b| ya\\b| mensajes| textos| nada| otra vez| de nuevo| por favor)',
  'no quiero (?:que me (?:escriban|manden|envien|contacten)|(?:recibir )?(?:(?:mas|sus|estos|tus) )*(?:mensajes|textos))',
  '(?:deja|deje|dejen|dejar|para|pare|paren) de (?:(?:escribir|mandar|enviar|textear|contactar)(?:me|nos)'
    + '|molestar(?:me|nos)?|(?:mandar|enviar) (?:mas )?(?:mensajes|textos))',
  '(?:dejame|dejeme|dejenme|dejanos) en paz',
  '(?:borra|borre|borren|quita|quite|quiten|elimina|elimine|eliminen) mi numero',
  '(?:borra|borre|borren|quita|quite|quiten|elimina|elimine|eliminen)me'
    + '(?=$| por favor| de (?:la|su|tu|esta|sus) (?:lista|mensajes|contactos))',
  '(?:darme|dame|denme|deme|dar) de baja',
), 'g');
const DONE = '(?=$| please| pls| now| again| anymore| to | from | about )';
const OPENING = new RegExp('^' + any(
  `(?:${QUIT}|cancel|end)${SOME} ${MSGS}${DONE}`,
  `(?:${QUIT}|cancel|end) (?:texting|textin|txting|messaging|contacting)(?: ${ME})?${DONE}`,
  `${QUIT} sending (?:(?:me|us)${SOME} )?(?:${MSGS}|stuff|these)${DONE}`,
  `${QUIT} (?:it|this|that)(?=$| please| now)`,
  `${QUIT} (?:bugging|bothering|harassing|spamming)(?: (?:me|us))?`,
  '(?:unsubscribe|unsuscribe|unsubcribe)(?: me)?',
  `opt(?:ing)? ?out(?: of${SOME} (?:${MSGS}|list))?`,
  `(?:remove me|remove my number|take me off|take my number off)${END}`,
  `(?:do not|don'?t|never) ${VERB} ${ME}(?: (?:again|anymore|any more|ever|please))*(?=$)`,
  `no more ${MSGS}(?=$| please| pls| thanks| from (?:you|u))`,
  `(?:i(?:'?d)? )?(?:want|wish|need|would like|like) to (?:unsubscribe|opt ?out|be (?:removed|unsubscribed)`
    + `|${QUIT} (?:receiving|getting)${SOME} ${MSGS})`,
  `(?:i )?(?:do not|don'?t) want (?:to (?:receive|get) )?(?:(?:any|more|anymore|these|your|the) )*${MSGS}`,
  '(?:i )?no longer (?:want|wish) to (?:receive|get)',
  '(?:i )?(?:already )?(?:told|asked) (?:you|u) not to (?:text|message|contact) me',
  "(?:i(?: am|'?m)? )?(?:hereby )?(?:withdraw(?:ing)?|revok(?:e|ing)) (?:my |all )?(?:consent|permission)",
  "(?:i )?(?:do not|don'?t|no longer) (?:consent|give (?:you )?(?:my )?(?:consent|permission))",
  '(?:my )?consent (?:is )?(?:withdrawn|revoked)',
  '(?:ya )?no mas (?:mensajes|textos)',
  '(?:quiero )?(?:darme|dar) de baja',
  'cancel(?:ar|en|e) (?:la |mi )?suscripcion',
  '(?:retiro|revoco|no doy) mi consentimiento',
));
// A negation just in front cancels a request. "why don't you stop" loses its "why don't you" to LEAD first.
const NEGATED = new RegExp("\\b(?:(?:don'?t|do not|never|not|no need to|won'?t|can'?t|cannot|didn'?t|doesn'?t)"
  + '(?: (?:ever|you|u|please|pls|just|want to|want you to|want u to))*'
  + '|(?:they|he|she|customers|clients|leads|someone|somebody)(?: (?:say|says|said|reply|replies))+) $');
const NEGADO = /\b(?:no|nunca)(?: quiero que)? $/;

// Rule 4. Spelling and filler are removed first, then nothing may be left over.
const SPELLING = [
  ['st+o+p+|stp+|sotp|stahp|stawp|stpo', 'stop'],
  ['(?:un sub|uns(?:ub|us))(?:s?c|c|s)?r?i?b?e?d?', 'unsubscribe'],
  ['txt', 'text'], ['txts', 'texts'], ['txting|textin|txtin|texing|texin', 'texting'], ['msg|mssg', 'message'],
  ['msgs|mssgs|mesages|messeges', 'messages'], ['msging|messagin|messging|mesaging', 'messaging'],
  ['u', 'you'], ['ur', 'your'], ['remov', 'remove'], ['delet', 'delete'], ['numbr|num', 'number'],
  ["dont|do not|can you not", "don't"], ['wanna', 'want to'],
].map(([pattern, word]) => [new RegExp(`(?<![a-z0-9'])(?:${pattern})(?![a-z0-9'])`, 'g'), word]);
const NOISE = new RegExp("(?<![a-z0-9'])(?:thank you|por favor|porfavor|porfa|gracias|right now|right away|from now on|for good|at all"
  + '|any ?more|the (?:hell|heck)|please|pls|plz|plez|kindly|thanks|thx|ty|ok|okay|k|hey|hi|hello|yes|yeah|just|now'
  + '|immediately|asap|already|forever|ever|again|seriously|honestly|actually|really|totally|completely|permanently'
  + '|fucking|freaking|frickin|effing|damn|dang|darn|bloody|omg|omfg|wtf|smh|ugh|dude|man|bro|sir|ma\'am|maam|guys'
  + "|idiot|jerk|asshole|loser|ya)(?![a-z0-9'])", 'g');
const V = '(?:stop|quit|cease and desist|cease|desist|discontinue|halt|end|cancel|knock off|cut out)';
const ING = '(?:texting|messaging|contacting|bothering|spamming|bugging|harassing)';
const DW = '(?:me|us|my|the|these|this|those|your|any|all|more|further|of|automated|marketing)';
const DET = `(?:${DW} )`;
const THINGS = '(?:text messages?|texts?|messages?|sms|notifications|alerts|updates|reminders|promos|promotions|ads|spam'
  + '|stuff|things|crap|junk)';
const WHO = '(?:me|us|this number|this phone|my number|my phone|my cell)';
const LIST = '(?:(?:your|the|this|these|that|our|any|all) )?(?:(?:contact|text|texting|sms|message|messaging|mailing'
  + '|marketing|phone) )?(?:list|database|contacts|system|texts|messages|thread|campaign)';
const ES_WRITE = '(?:escribas?|escriban|mandes?|manden|envies?|envien|contactes?|contacten|molestes?|molesten|textees?'
  + '|texteen)';
const PLAIN = new RegExp(
  "^(?:(?:no|nope|nah) (?=stop|quit|don't|leave|remove|take|unsubscribe))?"
  + "(?:(?:wrong number|not interested|i'?m not interested|i am not interested|nope|nah) )?"
  + "(?:(?:can|could|will|would) you |why (?:don't|can't|won't) you |you (?:need|have|got) to "
  + "|i (?:want|need|would like|wish) (?:you )?(?:to )?|i'd like (?:you )?(?:to )?|i'?m asking (?:you )?to "
  + '|i (?:said|told you(?: to)?|asked (?:you )?to|am asking you to) '
  + '|how many times (?:do i have to|do i need to|must i) (?:say|tell you(?: to)?|ask you(?: to)?) )*'
  + '(?:' + [
    `${V}(?: (?:it|this|that|sending(?: ${DW})*(?: ${THINGS})?|${ING}(?: ${WHO})?`
      + `|${DET}*(?:${THINGS}|subscription|service)))?(?: (?:to|on|at) ${WHO})?`,
    `(?:don't|never) (?:(?:text|message|contact|sms|disturb)(?: ${WHO})?|(?:bother|spam|bug|harass) ${WHO})`
      + '(?: no more)?',
    `(?:don't|never) send (?:(?:me|us)(?: ${DET}*(?:${THINGS}|anything))?|${DET}*(?:${THINGS}|anything))`,
    `no (?:(?:more|further) )?(?:text messages?|texts?|messages?|sms|contact|texting|messaging|spam)`
      + `(?: (?:to|on) ${WHO})?`,
    `(?:remove|delete|erase|forget|lose) (?:me|my (?:phone )?number|this number)(?: from ${LIST})?`,
    `(?:remove|delete|take) (?:from|off|of) ${LIST}`,
    '(?:take (?:me|my number|this number) (?:off|out of|of|from)|get me off|i want (?:off|out of))'
      + `(?: (?:(?:of )?${LIST}|this))?`,
    `(?:i )?(?:want to |would like to |wish to )?be (?:removed|unsubscribed)(?: from ${LIST})?`,
    `unsubscribe(?: me)?(?: from ${LIST})?`,
    `(?:i |i'?m )?opt(?:ing)? (?:me )?out(?: of ${LIST})?`,
    "(?:i )?(?:don't|no longer) (?:want|wish) (?:to (?:(?:receive|get) "
      + `${DET}*${THINGS}|hear from you|be (?:contacted|texted|messaged))`
      + `|${DET}*(?:texts?|messages?)|you to (?:text|message|contact) me)`,
    'leave (?:me|us) (?:alone|be)|go away|get lost|(?:fuck|piss|buzz|screw) off|knock it off|cut it out'
      + '|lay off(?: me)?|stfu',
    `enough (?:with ${DET}*)?(?:texts|messages|texting|messaging)`,
    // Spanish
    'basta|alto|para|detente',
    `(?:no me (?:llames|llamen) ni |(?:no|nunca) )(?:me )?${ES_WRITE}(?: (?:mas|mensajes|textos|nada))*`,
    '(?:deja|deje|dejen|para|pare|paren|basta) de (?:escribir|mandar|enviar|textear|contactar|molestar)'
      + '(?:me|nos)?(?: (?:mas )?(?:mensajes|textos))?',
    '(?:deten|detengan|para|pare|paren|cancela|cancelen) (?:(?:los|las|mis|estos|sus) )?(?:mensajes|textos)',
    'no quiero (?:recibir )?(?:(?:mas|sus|estos|tus|los) )*(?:mensajes|textos)',
    '(?:quitame|quitenme|sacame|saquenme|borrame|borrenme|eliminame|eliminenme)'
      + '(?: de (?:(?:la|su|tu|esta|sus) )?(?:lista|contactos|mensajes))?',
    '(?:borra|borre|borren|quita|quite|quiten|elimina|eliminen) mi numero',
    '(?:quiero )?(?:cancelar (?:la |mi )?suscripcion|dar(?:me)? de baja)|dame de baja|(?:dejame|dejenme) en paz',
  ].join('|') + ')'
  + "(?: (?:wrong number|not interested|i'?m not interested|i am not interested|this is spam|this is annoying|you))?$");

function plainWords(flat) {
  let found = flat.replace(/(?<=[a-z])0|0(?=[a-z])/g, 'o').match(/[a-z0-9']+/g) || [];
  if (found.length > 2 && found.every(word => word.length === 1)) found = [found.join('')]; // "s t o p"
  let text = found.join(' ');
  for (const [pattern, word] of SPELLING) text = text.replace(pattern, word);
  const kept = text.replace(NOISE, ' ').split(' ').filter(Boolean);
  return kept.filter((word, i) => !i || word !== kept[i - 1]).join(' '); // "stop stop stop"
}

const words = text => text.split(/[\s\x1c-\x1f\x85]+/).filter(Boolean).join(' ');
const bare = clause => (clause.replace(FILLER, ' ').match(/[a-z0-9']+/g) || []).join(' ');

function requested(clause, question) {
  const lead = LEAD.exec(clause)[0];
  const core = clause.slice(lead.length);
  if (HYPOTHETICAL.test(core) || (question && core.startsWith('no more'))) return false;
  const asking = question || ASKING.test(lead);
  if (lead && CLAUSE.test(bare(core))) return true; // "i said stop", "will you please stop"
  const opening = OPENING.exec(core);
  const found = opening ? [opening] : [];
  for (const [anywhere, negation] of [[ANYWHERE, NEGATED], [SPANISH, NEGADO]]) {
    for (const m of core.matchAll(anywhere)) {
      if (!negation.test(core.slice(Math.max(0, m.index - 60), m.index))) found.push(m);
    }
  }
  return found.some(m => !asking || TRAIL.test(core.slice(m.index + m[0].length)));
}

/** @param {unknown} body an inbound text. @returns {boolean} */
export function optedOut(body) {
  if (typeof body !== 'string') return false;
  // As Python reads it: "ß" folds to "ss", and any other foreign letter still counts as part of a word.
  const text = body.toLowerCase().replace(/ß/g, 'ss').normalize('NFKD').replace(/[\p{Mn}\p{Cf}]/gu, '')
    .replace(/(?![\x00-\x7f])[\p{L}\p{N}]/gu, '_')
    .replace(/[\u2018\u2019\u02bc\u00b4`\u2032]/g, "'");
  const flat = words(text);
  if (ALONE.test(bare(flat))) return true;
  const plain = [...flat].length <= 160 ? plainWords(flat) : ''; // a plain stop is short
  if (PLAIN.test(plain) && !(flat.includes('?') && plain.startsWith('no '))) return true;
  const start = START.exec(flat.replace(/^[ "'*-]+/, ''));
  if (start && !(start.groups.soft && /^[^.!?]*\?/.test(flat))) return true;
  const parts = text.split(/([.!?\n]+)/);
  for (let i = 0; i < parts.length; i += 2) {
    for (const piece of parts[i].split(/[,;:]+/)) {
      const clause = words(piece.replace(/[\u00bf\u00a1]/g, ' '));
      if (CLAUSE.test(bare(clause)) || requested(clause, (parts[i + 1] || '').includes('?'))) return true;
    }
  }
  return false;
}
