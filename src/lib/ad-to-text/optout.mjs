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
import harmless from './harmless-words.mjs';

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
  `${QUIT} sending (?:me|us)${SOME}(?: (?:${MSGS}|stuff|things)|(?=$| please| pls))`,
  `(?:please|pls|plz) ${STOP}(?=$)`,
  `i (?:already )?(?:said|told (?:you|u)(?: to)?) stop(?=$| ${VERB})`,
  'leave me alone',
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
  `(?:(?:you|u) )?(?:just )?${QUIT} (?:texting|textin|txting|messaging|contacting)(?=$)`,
  '(?:you can )?(?:lose|delete|forget) my number',
  '(?:take|remove) (?:me|my number) (?:off|from) (?:of )?(?:your|the|this|these) (?:\\w+ )?(?:list|texts|messages)',
  'opt me out',
  `(?:do not|don'?t|never)(?: ever)? ${VERB} ${ME} (?:ever )?(?:again|anymore|any more)`,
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
  + '|(?:they|he|she|customers|clients|leads|people|prospects|everyone|someone|somebody)'
  + '(?: (?:just|always|often|usually|sometimes|then|all|say|says|said|reply|replies))*) $');
const NEGADO = /\b(?:no|nunca)(?: quiero que)? $/;

// Rule 4. Spelling and filler are removed first, then nothing may be left over.
const wordPatterns = pairs => pairs.map(([pattern, word]) =>
  [new RegExp(`(?<![a-z0-9'])(?:${pattern})(?![a-z0-9'])`, 'g'), word]);
const SPELLING = wordPatterns([
  ['st+o+p+|stp+|sotp|stahp|stawp|stpo', 'stop'],
  ['(?:un sub|uns(?:ub|us))(?:s?c|c|s)?r?i?b?e?d?', 'unsubscribe'],
  ['txt', 'text'], ['txts', 'texts'], ['txting|textin|txtin|texing|texin', 'texting'], ['msg|mssg', 'message'],
  ['msgs|mssgs|mesages|messeges', 'messages'], ['msging|messagin|messging|mesaging', 'messaging'],
  ['u', 'you'], ['ur', 'your'], ['remov', 'remove'], ['delet', 'delete'], ['numbr|num', 'number'],
  ["dont|do not", "don't"], ['wanna', 'want to'],
]);
const NOISE = new RegExp("(?<![a-z0-9'])(?:thank you|por favor|porfavor|porfa|gracias|right now|right away|from now on|for good|at all"
  + '|from this point(?: on| forward)?|going forward|moving forward|in the future|effective immediately'
  + '|any ?more|the (?:hell|heck)|please|pls|plz|plez|kindly|thanks|thx|ty|ok|okay|k|hey|hi|hello|yes|yeah|just|now'
  + '|immediately|asap|already|forever|ever|again|seriously|honestly|actually|really|totally|completely|permanently'
  + '|respectfully|formally|hereby|possibly|fucking|freaking|frickin|effing|damn|dang|darn|bloody|omg|omfg|wtf|smh'
  + "|ugh|dude|man|bro|sir|ma'am|maam|guys|idiot|jerk|asshole|loser|ya|hola|senor|senora|disculpe)(?![a-z0-9'])", 'g');
// Polite wrappers, rewritten after the filler is gone.
const PHRASES = wordPatterns([
  ['(?:would|do) you mind not', "don't"], ['(?:would|do) you mind', 'can you'],
  ['(?:can|could|will|would) you not', "don't"],
]);
const V = '(?:stop|stopping|stopped|quit|quitting|cease and desist|cease|ceasing|desist|discontinue|discontinuing|halt|end'
  + '|ending|cancel|cancell?ing|terminate|suspend|knock off|cut out|(?:refrain|desist|cease) from)';
const ING = '(?:texting|messaging|contacting|bothering|spamming|bugging|harassing|reaching out(?: to)?|writing(?: to)?'
  + '|hitting up|communicating(?: with)?|receiving|getting)';
const DO = '(?:text|message|contact|sms|disturb|reach out(?: to)?|write(?: to)?|hit up|hit (?:me|us) up|communicate with)';
const DW = '(?:me|us|my|the|these|this|those|your|any|all|more|further|future|of|other|automated|marketing|promotional'
  + '|sales|unwanted)';
const DET = `(?:${DW} )`;
const THINGS = '(?:text messages?|texts?|messages?|sms|communications?|correspondence|contact|outreach|solicitations?'
  + '|notifications|alerts|updates|reminders|promos|promotions|ads|spam|stuff|things|crap|junk)';
const WHO = '(?:me|us|this number|this phone|my number|my phone|my cell)';
const TO = `(?: (?:to|on|at|with) ${WHO}| from (?:you|your (?:company|business)))`;
const LIST = '(?:(?:your|the|this|these|that|our|my|any|all) )?'
  + '(?:(?:contact|text|texting|sms|message|messaging|mailing|marketing|phone|subscriber|distribution|calling'
  + '|customer) )?(?:lists?|database|contacts|system|texts|messages|thread|campaign|records?|files?|crm)';
const MINE = '(?:me|this number|this phone|(?:all )?my (?:(?:personal|phone|cell|mobile|contact) )*'
  + '(?:number|details|information|info|data|name|contacts?|cell|mobile|phone))';
const OUT = `(?: (?:from|off|out of)(?: of)? ${LIST}| off| this)?`;
const ES_STOP = '(?:deja|deje|dejen|dejes|dejar|para|pare|paren|pares|basta|cese|cesen|detenga|detengan)';
const ES_INF = '(?:escribir|mandar|enviar|contactar|molestar|textear)(?:me|nos)?';
const ES_DO = '(?:escriba|escribas|escriban|mande|mandes|manden|envie|envies|envien|contacte|contactes|contacten'
  + '|moleste|molestes|molesten|textee|textees|texteen)(?:me|nos)?';
const ES_THINGS = '(?: (?:mas|sus|estos|tus|los|de|mensajes|textos|sms|cosas|publicidad|nada))*';
const ES_FROM = '(?: de (?:(?:la|su|tu|esta|sus) )?(?:lista|base de datos|contactos|mensajes|sistema))?';
const PLAIN = new RegExp(
  "^(?:(?:no|nope|nah) (?=stop|quit|don't|leave|remove|take|unsubscribe))?"
  + "(?:(?:wrong number|not interested|i'?m not interested|i am not interested|nope|nah) )?"
  + "(?:(?:can|could|will|would) you |why (?:don't|can't|won't) you |you (?:people )?(?:(?:need|have|got) to )?"
  + "|i (?:want|need|would like|wish) (?:you )?(?:to )?|i'd like (?:you )?(?:to )?|i'?m asking (?:you )?to "
  + '|i (?:said|told you(?: to)?|asked (?:you )?to|am asking you to) '
  + '|i (?:ask|request|am requesting|must ask) (?:that )?(?:you )?(?:to )?'
  + '|this is (?:a |my )?(?:formal )?(?:request|notice) to '
  + '|how many times (?:do i have to|do i need to|must i) (?:say|tell you(?: to)?|ask you(?: to)?) '
  + '|(?:would it be|is it) possible (?:for you )?to |is there (?:any|a) way (?:for you to |you can |to )'
  + '|any chance (?:you )?(?:can|could) '
  + "|i(?:'d| would) (?:appreciate it|be grateful|prefer) if you (?:could |would )?)*"
  + '(?:' + [
    `${V}(?: (?:it|this|that|sending(?: ${DW})*(?: ${THINGS})?|${ING}(?: ${WHO})?(?: ${DET}*${THINGS})?`
      + `|${DET}*(?:${THINGS}|subscription|service)))?${TO}?`,
    '(?:can you )?make (?:it|this|these|them|the (?:texts|messages)) stop',
    `(?:don't|never|not|no need to) (?:bother )?(?!receiving|getting)(?:${DO}(?: ${WHO})?|${ING}(?: ${WHO})?`
      + `|(?:bother|spam|bug|harass) ${WHO})${TO}?(?: no more)?`,
    `(?:don't|never|not) (?:send|sending)(?: (?:me|us))?(?: ${DET}*(?:${THINGS}|anything(?: else)?)`
      + `| (?:of )?(?:these|those|this|that|them))?${TO}?`,
    `no (?:(?:more|further) )?(?:text messages?|texts?|messages?|sms|contact|texting|messaging|spam)${TO}?`,
    `(?:remove|removed|removing|delete|deleting|erase|forget|lose|scrub|purge|wipe|unlist|exclude) ${MINE}${OUT}`,
    `(?:take|taking) ${MINE} (?:off|out of|of|from)(?: (?:(?:of )?${LIST}|this))?`,
    `(?:remove|delete|take) (?:from|off|of) ${LIST}`,
    `(?:get me off|i want (?:off|out of))(?: (?:(?:of )?${LIST}|this))?`,
    '(?:(?:can|could|may) i )?(?:i )?(?:want to |would like to |wish to )?(?:be|get) '
      + `(?:removed|unsubscribed|taken(?= off))${OUT}`,
    `(?:i )?(?:request|want) removal${OUT}`,
    `(?:(?:can|could|may) i )?unsubscribe(?: me)?(?: from (?:${LIST}|${DET}*${THINGS}))?`,
    `(?:(?:can|could|may) i |i |i'?m )?opt(?:ing)? (?:me )?out(?: (?:of|from) (?:${LIST}|${DET}*${THINGS}))?`,
    "(?:i )?(?:don't|no longer) (?:want|wish) (?:to (?:(?:receive|get) "
      + `${DET}*${THINGS}|hear from (?:you|this)|be (?:contacted|texted|messaged))`
      + `|${DET}*(?:texts?|messages?|sms|promotions|communications?)`
      + `|you (?:to )?(?:${DO}|${ING}|send|sending)(?: ${WHO})?(?: ${DET}*${THINGS})?)`,
    `(?:i'?m |i am )?(?:no longer|not) interested in (?:(?:receiving|getting) )?${DET}*(?:texts|messages)`,
    'leave (?:me|us) (?:alone|be)|go away|get lost|(?:fuck|piss|buzz|screw) off|knock it off|cut it out'
      + '|lay off(?: me)?|stfu',
    `enough (?:with ${DET}*)?(?:texts|messages|texting|messaging)`,
    // Spanish: an optional polite opening, then the request.
    '(?:(?:me )?(?:puede|puedes|pueden|podria|podrias|podrian) |(?:quiero|necesito|deseo|quisiera) (?:que )?'
      + '|(?:les|le) pido (?:que )?|favor de |me quiero )?(?:' + [
      'basta|alto|para|detente',
      `(?:no me (?:llames|llamen) ni |(?:no|nunca) )(?:me |nos )?${ES_DO}${ES_THINGS}`,
      'no (?:me )?(?:vuelva|vuelvas|vuelvan) a ' + ES_INF + ES_THINGS,
      'no me (?:sigas|siga|sigan) (?:escribiendo|mandando|enviando|contactando|molestando)' + ES_THINGS,
      `no (?:escribirme|mandarme|enviarme|contactarme)${ES_THINGS}`,
      `${ES_STOP} de (?:${ES_INF}|recibir)${ES_THINGS}`,
      '(?:deten|detenga|detengan|para|pare|paren|cancela|cancele|cancelen|cancelar|anula|anule|anulen|anular)'
        + ' (?:(?:los|las|mis|estos|sus|la|mi) )?(?:mensajes|textos|envios|suscripcion)',
      'no (?:quiero|deseo) (?:recibir )?(?:(?:mas|sus|estos|tus|los) )*(?:mensajes|textos|publicidad)',
      '(?:recibir )?(?:(?:mas|sus|estos|tus|los) )*(?:mensajes|textos|publicidad) no',
      `(?:quita|quite|quiten|saca|saque|saquen|borra|borre|borren|elimina|elimine|eliminen)(?:me|nos)${ES_FROM}`,
      `(?:quitar|sacar|borrar|eliminar)me${ES_FROM}`,
      '(?:borra|borre|borren|borrar|quita|quite|quiten|quitar|elimina|elimine|eliminen|eliminar) '
        + `(?:mi (?:numero|telefono|informacion|contacto)|mis datos)${ES_FROM}`,
      '(?:dame|deme|denme|darme|dar) de baja|(?:solicito|pido|quiero) (?:la |mi )?baja|(?:la |mi )?baja',
      '(?:dejame|dejeme|dejenme) en paz',
      'no me (?:envien|envie|manden|mande) (?:mas )?publicidad',
    ].join('|') + ')',
  ].join('|') + ')'
  + "(?: (?:wrong number|not interested|i'?m not interested|i am not interested|this is spam|this is annoying|you))?$");

function plainWords(flat) {
  let found = flat.replace(/(?<=[a-z])0|0(?=[a-z])/g, 'o').match(/[a-z0-9']+/g) || [];
  if (found.length > 2 && found.every(word => word.length === 1)) found = [found.join('')]; // "s t o p"
  let text = found.join(' ');
  for (const [pattern, word] of SPELLING) text = text.replace(pattern, word);
  text = text.replace(NOISE, ' ').split(' ').filter(Boolean).join(' ');
  for (const [pattern, word] of PHRASES) text = text.replace(pattern, word);
  const kept = text.split(' ').filter(Boolean);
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

// As Python reads it: "ß" folds to "ss".
const cleaned = body => body.toLowerCase().replace(/ß/g, 'ss').normalize('NFKD').replace(/[\p{Mn}\p{Cf}]/gu, '')
  .replace(/[\u2018\u2019\u02bc\u00b4`\u2032]/g, "'");
// Any other foreign letter still counts as part of a word.
const foreignAsWord = text => text.replace(/(?![\x00-\x7f])[\p{L}\p{N}]/gu, '_');

/** @param {unknown} body an inbound text. @returns {boolean} */
export function optedOut(body) {
  if (typeof body !== 'string') return false;
  const text = foreignAsWord(cleaned(body));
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

// A text the rule above does not read as a stop may still be one. The same list as Skill 87: add to
// both, and never remove a signal to hold fewer texts. MAIN is matched as Python matches it.
const MAIN = /^[\t\n\v\f\r \x1c-\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*(?:stopall|stop|unsubscr[i\u0130\u0131]be|cancel|end|qu[i\u0130\u0131]t)(?![\p{L}\p{N}_])/iu;
const SIGNAL_STARTS = ('stop unsub cancel quit cease desist halt discontinu terminat remov delet eras block report spam '
  + 'harass annoy bother pester consent permission lawyer attorney legal complain unwanted solicit '
  + 'anymore fuck fck fuk stfu basta baja borr elimin molest desuscri suscrip disturb scam scram junk '
  + 'acos abogad demand denunci bloque fastidi equivocad refrain withdr revok revoc prohib forbid '
  + 'unauthoriz intrus invasi gdpr ccpa lawsuit litig violat illegal fraud phish stalk disrespect '
  + 'irritat frustrat nuisance unwelcom uninvit inappropriat offens disgust deactivat unsu unscri '
  + 'suspend expung exclud unlist decease insist rechaz anul retiren retirenme retireme saquen saqueme '
  + 'cancl remve rmove romove uninterested blacklist approach warning sacame sacarme quiten quitame '
  + 'quitenme quiteme quitarme callate callense olviden olvidense olvidate olvidese pierdan').split(' ');
const SIGNAL_WORDS = new Set(('opt optout opting sue dnc tcpa fcc wtf alto pare paren parar deja deje dejen dejame dejeme dejenme '
  + 'shut screw piss hate harto harta dnd stp sotp stahp mute hush shush objecting objection bugging '
  + 'police ftc gtfo foh kys farewell ciao chao chau vete decline dealings pierda largate larguese '
  + 'larguense hell holla outta olvidalo stpo ahorrense ahorrate ahorrese loser losers idiot idiots '
  + 'moron morons asshole assholes bitch jerk jerks scumbag clown clowns bullshit fu gfy').split(' '));
const NO_WORDS = new Set('no not never nunca ni without cannot dont cant wont didnt doesnt wouldnt shouldnt isnt'.split(' '));
const CONTACT_STARTS = ('text txt messag msg sms contact send writ reach call number phone list mensaje texto escrib mand '
  + 'envi numero lista llam communicat correspond notif promo advert subscri inbox outreach follow busc '
  + 'busqu sigan marqu marcarm comunic notific anunci publicidad recibir reciba').split(' ');
const WANT_WORDS = new Set(('more longer mas want need wish interested interest quiero deseo interesa interesado '
  + 'interesada').split(' '));
const SHORT_WORDS = new Set(('done enough leave alone away lost off end forget lose bye goodbye adios nah nope pass paso fuera').split(' '));
// Two words next to each other, apostrophes dropped.
const PAIRS = ('no longer,no more,no further,not interested,no interest,never again,not again,please dont,please no,'
  + 'favor no,leave me,leave us,enough of,sick of,tired of,fed up,go away,back off,f off,the hint,a hint,'
  + 'kick rocks,pound sand,further contact,further messages,further communication,further correspondence,'
  + 'further texts,these off,them off,this off,texts off,messages off,me off,us off,name off,number off,'
  + 'drop me,keep getting,keep sending,keep texting,keep messaging,keep calling,still texting,'
  + 'still messaging,still sending,still calling,getting these,receiving these,sending these,end these,'
  + 'end this,end all,close my,rather not,prefer not,rather you,your list,your system,your database,'
  + 'your records,your contacts,never signed,never asked,never agreed,never gave,never requested,'
  + 'never subscribed,never registered,didnt sign,not sign,passed away,wrong person,wrong guy,wrong lady,'
  + 'too many,too often,want nothing,another direction,ill pass,well pass,no soy,no mas,no deseo,'
  + 'su lista,tu lista,su sistema,su base,sus contactos,hasta nunca,not for,all set,hard pass,my line,'
  + 'hit me,your distance,good here,good thanks,leave my,number alone,close out,close our,ya no,mejor no,'
  + 'bien asi,de opinion,changed my,no thanks,no thank,no thx,no ty,no gracias,thanks anyway,nah thanks,'
  + 'nah im,enough is,thats enough,enough already,es suficiente,nunca mas,end it,bug off,buzz off,'
  + 'screw off,sod off,butt out,zip it,lay off,knock it,goodbye forever,bye forever,forget it,'
  + 'forget about,forget me,lose me,lost interest,mind your,my wishes,plz no,pls no,last warning,wipe my,'
  + 'wipe all,dio mi,dieron mi,saber nada,quiero nada,let me be,let us be,let this be,'
  + 'let it be,give up on,move on').split(',').map(pair => ` ${pair} `);
// Words from every group, anywhere in the text.
const TOGETHER = [
  ['wrong', 'number'],
  ['dont never no not', 'more', 'them these those'],
  ['why', 'my', 'number phone'],
  ['why', 'you', 'calling contacting message messaging msg text texting'],
  ['alerts messages notification notifications texts', 'off'],
  ['salgo salir salirme', 'base contactos grupo lista sistema'],
  ['number numero', 'pierde pierdete'],
  ['done finished through', 'with', 'all company conversation it messages service services texts them these this you your'],
  ['number numero', 'consiguieron consiguio dieron dio gave get got obtuvieron obtuvo sacaron'],
  ['number numero', 'forget lose olvida'],
  ['count keep leave leaving', 'out', 'me name number us'],
  ['cansada cansado demasiadas demasiado demasiados tanto tantos', 'llamadas mensaje mensajes texto textos']].map(groups => groups.map(group => new Set(group.split(' '))));
const NEGATED_PAIRS = ['me interesa', 'hear from', 'to hear', 'to receive', 'in touch'].map(pair => ` ${pair} `);
const ALONE_SIGNALS = new Set(['dont', 'please dont', 'seriously', 'ugh', 'smh', 'bruh', 'beat it', 'jog on', 'salir']);
const STOP_SIGNS = /[\u{26d4}\u{270b}\u{1f44e}\u{1f4f5}\u{1f590}\u{1f595}\u{1f6ab}\u{1f6d1}\u{1f91a}]/u;

// Refusals and dismissals that need their words in order, however long the text around them.
const REFUSED = new RegExp(
  String.raw` (?:not|never) (?:\S+ ){0,3}(?:interested|interest) | no (?:estoy |estamos |me |nos )(?:\S+ ){0,2}(?`
  + String.raw`:interesad[oa]s?|interesa) | no tengo (?:ningun )?interes | (?:not|dont|never|no) (?:\S+ ){0,2}(?:(?`
  + String.raw`:want|wish) (?:this|these|any|it|them|that|more|your)|need (?:these|your)|(?:want|wish) to (?:receiv`
  + String.raw`e|hear|be (?:contacted|texted|messaged|called|bothered|on)|get (?:any|these|your|texts|messages))) |`
  + String.raw` no (?:(?:los|las|lo|me) )?(?:quiero|deseo) (?:mas|nada|sus|su|esto|estos|estas|saber|recibir) | no `
  + String.raw`(?:los|las|lo) (?:quiero|deseo) | (?:this|these|it|texts|messages) (?:has|have|needs|need|gotta|got|`
  + String.raw`must) to end | want (?:this|these|it|them) to end | thank(?:s| you) but no | (?:i|we) (?:will|gonna)`
  + String.raw` pass (?!(?:the|this|it|that|by|on|along|your|my) )| (?:went|going|go) (?:with (?:another|someone|a `
  + String.raw`different)|elsewhere) | not my (?:thing|cup) | get a life | stay away from (?:me|us|my) | respect my`
  + String.raw` privacy | answer is no | want out (?!of town )| (?:get|take) me out of (?:this|these|your) | take (`
  + String.raw`?:this|my|the) number out | (?:quiero|deseo) salir de (?:esto|esta|su) | (?:we are|were|we re) done `
  + String.raw`here | conversation (?:is )?over (?!(?:the|a|zoom|text|email|coffee|lunch|dinner) )| end of (?:discu`
  + String.raw`ssion|conversation) | give it a rest |(?<! i) f (?:u|you) | (?:not|dont|never) include me | save you`
  + String.raw`r (?:time|breath) | no use for (?:you|your|this|these|it) | not buying (?!(?:a|an|the|another|new|on`
  + String.raw`e|it) )| number (?:now )?belongs to | not the person (?:you|u) `);

function signal(plain) {
  let text = (foreignAsWord(plain).match(/[a-z0-9']+/g) || []).join(' ')
    .replace(/(?<=[a-z])0|0(?=[a-z])/g, 'o') // "st0p"
    .replace(/(?<![a-z0-9'])(?:[a-z] ){2,}[a-z](?![a-z0-9'])/g, run => run.replaceAll(' ', '')); // "s t o p"
  for (const [pattern, word] of SPELLING) text = text.replace(pattern, word);
  const found = text.split(' ').filter(Boolean);
  const starts = (word, list) => list.some(start => word.startsWith(start));
  const negated = found.some(word => NO_WORDS.has(word) || word.endsWith("n't"));
  const short = text.replace(NOISE, ' ').split(' ').filter(Boolean);
  const joined = ` ${found.join(' ').replaceAll("'", '')} `;
  const plainWords = new Set(joined.split(' '));
  return found.some(word => starts(word, SIGNAL_STARTS) || SIGNAL_WORDS.has(word))
    || (negated && found.some(word => starts(word, CONTACT_STARTS)))
    || (negated && found.length <= 8 && found.some(word => WANT_WORDS.has(word)))
    || PAIRS.some(pair => joined.includes(pair))
    || (negated && NEGATED_PAIRS.some(pair => joined.includes(pair)))
    || TOGETHER.some(groups => groups.every(group => [...group].some(word => plainWords.has(word))))
    || ALONE_SIGNALS.has(joined.trim()) || REFUSED.test(joined) || STOP_SIGNS.test(plain)
    || (short.length <= 6 && short.some(word => SHORT_WORDS.has(word)))
    || /(?![a-z])\p{L}/u.test(plain); // a script the rule cannot read
}

// A line or sentence ends at a break, or at . ! ? ; before a space: not inside a price or a web address, and not
// after an abbreviation or an initial.
const BOUNDARY = /[\r\n\u2028\u2029]+|(?<=[.!?;])(?<!(?<![\p{L}\p{N}])(?:mr|mrs|ms|dr|dra|lic|st|ave|apt|blvd|rd|sr|jr|sra|srta|vs|etc|approx|[a-hj-z])\.)[ \t\xa0]+/iu;
const STRICTEST = ['stop', 'asked', 'unsure', 'ordinary'];

// Not knowing a way of saying stop is the normal case. So a text is answered only when it is known to be
// ordinary: nothing above flags it and every word in it is in harmless-words.mjs. A new wording, a typo,
// another language or an emoji is not there, and holds the contact. Add a word only from a held text a
// person released. A word in NEVER is never harmless, whatever the list says.
const NEVER = new Set((
  'no not never nope nah none nothing nobody neither nor without cannot dont cant wont didnt doesnt wouldnt ' +
  'shouldnt isnt aint arent wasnt werent havent hasnt hadnt couldnt ' +
  'off out away alone over done leave leaves leaving left end ends ending ended quit quits quitting ' +
  'text texts texted texting txt txts message messages messaged messaging msg msgs number numbers list lists listed ' +
  'call calls called calling contact contacts contacted contacting send sends sending sent ' +
  'who wrong ' +
  'nunca jamas ni nada nadie tampoco sin fuera paz deja deje dejen dejar dejame solo sola fin terminar termine ' +
  'salir salgo quitar quita quiten mensaje mensajes texto textos textear numero numeros lista listas llamar llama ' +
  'llame llamen llamada llamadas contacto contactar contacten enviar envia envie envien manda mande manden mandar ' +
  'escribir escriba escriban quien quienes equivocado equivocada'
).split(' ').filter(Boolean));
const HARMLESS = new Set(harmless.split(/\s+/).filter(word => word && !NEVER.has(word) && !word.endsWith("n't")));

/** Anything that is not punctuation counts as a word, so an emoji or another alphabet is one. */
const tokens = flat => (flat.match(new RegExp(`[a-z']+|[0-9]+|(?:(?!${MARK})[^ a-z0-9'])+`, 'gu')) || [])
  .map(word => word.replace(/^'+|'+$/g, '')).filter(Boolean);

// A campaign's approved ad text brings its own words and default goal wording, for that campaign only. Never a
// no-word, a going-away word or a word about texting.
const GOAL_PHRASES = ['find out']; // "How can I find out if I qualify?"; "out" alone stays never-harmless
const NOT_OFFER = new Set([...NEVER, ...NO_WORDS, ...SHORT_WORDS, ...SIGNAL_WORDS,
  ...('go goes going gone close closed closing finish finished finishing reply replies replying respond responding '
    + 'email emails skip skips skipping drop drops dropped dropping exit exits pause paused hold trash waste '
    + 'wasted wasting pest pests').split(' ')]);
const offerWord = word => /^[a-z']*[a-z][a-z']*$/.test(word) && !NOT_OFFER.has(word) && !word.endsWith("n't")
  && ![...SIGNAL_STARTS, ...CONTACT_STARTS].some(start => word.startsWith(start));

// An ad's own word counts only inside the ad's own phrase ("junk removal"), so an offer name cannot open a
// dismissal made from one of its words ("kick me", "take a hike"). No word list would know every offer.
const GLUE = new Set('a an and at for in my of on or our the to with your'.split(' '));
function neighbours(text) {
  const found = tokens(text).filter(word => !GLUE.has(word));
  return found.slice(1).map((word, i) => [found[i], word]);
}

/** At least one word, and every one a number, a harmless word or one from a phrase of the approved ad text. */
function known(flat, adText) {
  const ad = words(cleaned(adText));
  const phrases = new Set(neighbours(ad).map(pair => pair.join(' ')));
  const own = new Set(neighbours(flat).filter(pair => phrases.has(pair.join(' '))).flat().filter(offerWord));
  for (const phrase of GOAL_PHRASES) {
    const edged = new RegExp(`(?<![a-z'])${phrase}(?![a-z'])`, 'g');
    if (ad.search(edged) >= 0) flat = flat.replace(edged, ' ');
  }
  const found = tokens(flat);
  return found.length > 0 && found.every(word => /^[0-9]+$/.test(word) || HARMLESS.has(word) || own.has(word));
}

/** "stop" is recorded; "asked" and "unsure" hold the contact; "ordinary" is answered. The whole text is
 * judged, and each line and sentence on its own; the strictest answer wins. A sentence alone records a
 * stop only where main's own rule records the whole text. isKnown also holds any text with a word that is
 * not harmless, or in the campaign's approved ad text.
 * @param {unknown} body @param {boolean} [isKnown] @param {string} [adText] @returns {'stop'|'asked'|'unsure'|'ordinary'} */
export function verdict(body, isKnown = true, adText = '') {
  if (typeof body !== 'string') return 'ordinary';
  const whole = judge(body, isKnown, adText), parts = body.split(BOUNDARY);
  if (parts.length === 1) return whole;
  let worst = STRICTEST[Math.min(...parts.filter(part => part.trim()).map(part => STRICTEST.indexOf(judge(part, false))), 3)];
  if (worst === 'stop' && !MAIN.test(body)) worst = 'asked';
  return STRICTEST.indexOf(worst) < STRICTEST.indexOf(whole) ? worst : whole;
}

/** @returns {'stop'|'asked'|'unsure'|'ordinary'} */
function judge(body, isKnown, adText = '') {
  const plain = cleaned(body);
  if (optedOut(body)) return MAIN.test(body) || ALONE.test(bare(words(foreignAsWord(plain)))) ? 'stop' : 'asked';
  return MAIN.test(body) || signal(words(plain)) || (isKnown && !known(words(plain), adText)) ? 'unsure' : 'ordinary';
}

// Punctuation and brackets; not emoji, which say something on their own.
const MARK = String.raw`[!-/:-@\[-\x60{-~\u00a1\u00ab\u00b7\u00bb\u00bf\u2010-\u205e]`;

/** The line the ad puts before its code. */
export const CODE_LABEL = "Here's my priority code:";

/** The verdict on what the customer wrote. The ad's code is taken out, with the punctuation around it and
 * the fixed label, and the rest is judged as if neither had been there. The code excuses nothing the customer
 * wrote. The approved ad text's words are harmless for its campaign. Exactly that text beside its code is held
 * only if the opt-out rule itself reads it as a request, so the ad's own first text is never held.
 * @param {unknown} body @param {string} [prefix] the route's four-character code prefix, if known
 * @param {unknown} [adText] the campaign's approved customer message
 * @returns {'stop'|'asked'|'unsure'|'ordinary'} */
export function heldKind(body, prefix, adText) {
  if (typeof body !== 'string' || !/^[A-Z0-9]{4}$/.test(prefix || '')) return verdict(body);
  const code = `(?<![\\p{L}\\p{N}])${prefix}-[ABCDU]-[A-HJ-NP-Z2-9]{10}(?![\\p{L}\\p{N}])`;
  const [gap, edge] = ['[ \\t\\r\\n\\xa0]', '[^ \\t\\r\\n\\xa0]']; // spelled out: \s differs from Python's
  const around = `(?:(?<!${edge})${MARK}+${gap}+)*${MARK}*${code}${MARK}*(?:${gap}+${MARK}+(?!${edge}))*`;
  const rest = body.replace(new RegExp(around, 'giu'), ' ');
  const ad = typeof adText === 'string' ? adText : '';
  if (rest === body) return verdict(body, true, ad);
  const label = CODE_LABEL.slice(0, -1).replaceAll("'", "['\u2018\u2019]?").split(' ').join(`${gap}+`); // any apostrophe or none
  const own = rest.replace(new RegExp(`${label}(?:${gap}*:)?`, 'giu'), ' '); // colon or not
  const flat = words(cleaned(own));
  if (ad && words(cleaned(ad)) === flat) {
    const kind = verdict(own, false);
    return kind === 'unsure' ? 'ordinary' : kind; // "Junk removal": the owner's own words
  }
  return verdict(own, tokens(flat).length > 0, ad);
}
