// Finds the languages of an Archive item from its language field and title, and labels the streams with them.
const names = new Intl.DisplayNames('en', { type: 'language', fallback: 'none' });
// Uploaders write a code (eng, en), a name (English) or a sentence ("ger (English subtitles)")
const CODES = ['af', 'sq', 'am', 'ar', 'hy', 'az', 'eu', 'be', 'bn', 'bs', 'bg', 'ca', 'zh', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fil', 'fi', 'fr', 'gl',
    'ka', 'de', 'el', 'gu', 'he', 'hi', 'hu', 'is', 'id', 'ga', 'it', 'ja', 'kn', 'kk', 'km', 'ko', 'ku', 'la', 'lv', 'lt', 'mk', 'ms', 'ml', 'mr',
    'mn', 'ne', 'no', 'fa', 'pl', 'pt', 'pa', 'ro', 'ru', 'sa', 'sr', 'si', 'sk', 'sl', 'so', 'es', 'sw', 'sv', 'ta', 'te', 'th', 'bo', 'tr', 'uk',
    'ur', 'uz', 'vi', 'cy', 'yi', 'zu'];
const nameOf = (code) => code === 'fil' ? 'Tagalog' : names.of(code);
const byName = new Map(CODES.map((code) => [nameOf(code).toLowerCase(), code]));
for (const [word, code] of Object.entries({ latino: 'es', castellano: 'es', 'español': 'es', espanol: 'es', esp: 'es', deutsch: 'de', 'français': 'fr',
    francais: 'fr', italiano: 'it', filipino: 'fil', tag: 'fil', tagalog: 'fil', mandarin: 'zh', cantonese: 'zh', farsi: 'fa', eng: 'en', ger: 'de', jap: 'ja', 'português': 'pt' })) byName.set(word, code);
const NAMES = [...byName.keys()].filter((name) => name.length > 2).sort((a, b) => b.length - a.length).join('|');
const TEXT = 'sub(?:title)?s?|subtitled|subbed|cc|captions?|titles?|cards?|intertitles?';

function codeOf(word) {
    const clean = word.toLowerCase().trim();
    if (byName.has(clean)) return byName.get(clean);
    if (!/^[a-z]{2,3}(-[a-z0-9]{2,4})?$/.test(clean)) return null;
    const code = Intl.getCanonicalLocales(clean)[0].split('-')[0];  // ger, deu and de are all "de"
    return ['nb', 'nn'].includes(code) ? 'no' : CODES.includes(code) ? code : null;
}

const add = (set, code) => { if (code) set.add(code); };
const word = (list) => new RegExp(`(?<![\\p{L}])(?:${list})(?![\\p{L}])`, 'giu');

/** What the uploader entered as the item's language. */
function fromField(field) {
    const audio = new Set(), subtitles = new Set();
    for (const part of [field || []].flat().flatMap((text) => String(text).split(/[,;/()&+]|\bwith\b|\band\b/i))) {
        const target = word(TEXT).test(part) || /silent/i.test(part) ? subtitles : audio;
        const whole = codeOf(part);
        if (whole) add(target, whole);
        else for (const [name] of part.matchAll(word(NAMES))) add(target, codeOf(name));
    }
    return { audio, subtitles };
}

/** What the title says about it: "Tagalog Dubbed", "[Hindi]", "Dual Audio Hindi English", "English Subs". The film's own name is taken
 *  out first and a bare language word doesn't count, or "The English Patient" and "The Italian Job" would name a language. */
function fromTitle(title, film) {
    const audio = new Set(), subtitles = new Set();
    let rest = ` ${title || ''} `.replace(/[._]/g, ' ');
    const words = (film || '').match(/[\p{L}\p{N}]+/gu);
    if (words) rest = rest.replace(new RegExp(`(?<![\\p{L}\\p{N}])${words.join('[^\\p{L}\\p{N}]+')}(?![\\p{L}\\p{N}])`, 'iu'), ' | ');
    const take = (pattern, target) => { rest = rest.replace(new RegExp(pattern, 'giu'), (...m) => { add(target, codeOf(m[1])); return ' | '; }); };
    take(`(?<!\\p{L})(${NAMES})[\\s-]*(?:${TEXT})(?!\\p{L})`, subtitles);
    take(`(?<!\\p{L})(?:${TEXT})[\\s:-]+(?:in[\\s]+)?(${NAMES})(?!\\p{L})`, subtitles);
    if (/dual[\s-]*audio|multi[\s-]*audio/i.test(rest)) for (const [name] of rest.matchAll(word(NAMES))) add(audio, codeOf(name));
    take(`(?<!\\p{L})(${NAMES})[\\s-]*(?:dub(?:bed)?|audio|version|language|spoken|dublado)(?!\\p{L})`, audio);
    take(`(?<!\\p{L})(?:dub(?:bed)?|audio)[\\s:-]+(?:in[\\s]+)?(${NAMES})(?!\\p{L})`, audio);
    take(`[\\[(]\\s*(${NAMES})\\s*[\\])]`, audio);
    return { audio, subtitles };
}

/** Languages of an item. The title wins over the field: uploaders often leave the field at English. */
function languagesOf(fields, film) {
    const title = fromTitle(fields.title, film), field = fromField(fields.language);
    return { audio: [...(title.audio.size ? title.audio : field.audio)], subtitles: [...new Set([...title.subtitles, ...field.subtitles])] };
}

const list = (codes) => codes.map(nameOf).join(', ');
// Stremio knows three-letter codes; for these languages its list has the older form
const LONG = { sq: 'sqi', ar: 'ara', bg: 'bul', zh: 'zho', hr: 'hrv', cs: 'cze', da: 'dan', nl: 'dut', en: 'eng', fi: 'fin', fr: 'fre', de: 'ger', el: 'ell', he: 'heb',
    hi: 'hin', hu: 'hun', id: 'ind', it: 'ita', ja: 'jpn', ko: 'kor', no: 'nor', fa: 'per', pl: 'pol', pt: 'por', ro: 'ron', ru: 'rus', sr: 'srp', sk: 'slo',
    sl: 'slv', es: 'spa', sv: 'swe', th: 'tha', tr: 'tur', uk: 'ukr', vi: 'vie', ta: 'tam', te: 'tel', ml: 'mal', bn: 'ben', ur: 'urd' };

/** Language of a subtitle file by its name: "film.en.srt", "film_German.srt". "asr" files are written down from the sound. */
function subtitleLanguage(name, audio) {
    const base = name.split('/').pop().replace(/\.(srt|vtt|ass)$/i, '');
    let code = null;
    const last = base.replace(/[._\s-]*(?:forced|sdh|cc|subs?|subtitles?|hi)$/i, '').match(/[._\s\-[(]([\p{L}]{2,}(?:-\p{L}{2})?)[\])]?$/u);
    if (last) code = codeOf(last[1]);
    if (!code && /\.asr$/i.test(base) && audio.length === 1) code = audio[0];
    return code ? LONG[code] || nameOf(code) : 'Language not stated';
}

/** Puts the language in front of each link's name and keeps links of one language together, unstated ones last. */
function labelled(streams) {
    const groups = new Map();
    for (const { language, ...stream } of streams) {
        const label = list(language.audio) || 'Language not stated';
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label).push({ ...stream, name: `🔊 ${label} • ${stream.name}`,
            description: language.subtitles.length ? `${stream.description}\nSubtitles, says the uploader: ${list(language.subtitles)}` : stream.description });
    }
    const unstated = groups.get('Language not stated') || [];
    groups.delete('Language not stated');
    return [...[...groups.values()].flat(), ...unstated];
}

module.exports = { languagesOf, subtitleLanguage, labelled };
