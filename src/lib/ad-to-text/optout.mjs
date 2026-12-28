// Opt-outs. The same rule as Skill 87 crm/inbound.py: change both, and the shared
// tests/fixtures/ad-to-text-optout-examples.json, together.
// The text is lower-cased, accents and invisible characters removed, apostrophes straightened
// and spaces collapsed. It opts out when
//   1. the whole text is an opt-out word, or one clause of it is "stop" or "unsubscribe";
//   2. it starts with stop, unsubscribe, cancel, end or quit, except the listed everyday uses;
//   3. a clause holds a request aimed at us (ANYWHERE, SPANISH), or starts with one (OPENING).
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
const OPENING = new RegExp('^' + any(
  `(?:${QUIT}|cancel|end)${SOME} ${MSGS}`,
  `(?:${QUIT}|cancel|end) (?:texting|textin|txting|messaging|contacting)(?: ${ME})?`,
  `${QUIT} sending (?:(?:me|us)${SOME} )?(?:${MSGS}|stuff|these)`,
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
const NEGATED = /\b(?:don'?t|do not|never|not|no need to)(?: (?:ever|you|u|please|pls|just|want to|want you to|want u to))* $/;
const NEGADO = /\b(?:no|nunca)(?: quiero que)? $/;

const words = text => text.split(/[\s\x1c-\x1f\x85]+/).filter(Boolean).join(' ');
const bare = clause => (clause.replace(FILLER, ' ').match(/[a-z0-9']+/g) || []).join(' ');

function requested(clause, question) {
  const lead = LEAD.exec(clause)[0];
  const core = clause.slice(lead.length);
  if (HYPOTHETICAL.test(core)) return false;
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
