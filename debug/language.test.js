const assert = require('node:assert/strict');
const test = require('node:test');
const { languagesOf, subtitleLanguage, labelled } = require('../language');

test('finds the languages of an upload', () => {
    const cases = [
        // title, language field, film name, audio, subtitles
        ['Example Movie - Tagalog Dubbed', ['tag'], 'Example Movie', ['fil'], []],
        ['Example Movie [Hindi]', ['eng'], 'Example Movie', ['hi'], []],
        ['Example Movie Dual Audio Hindi English', undefined, 'Example Movie', ['hi', 'en'], []],
        ['Example Movie English Subs', ['ger'], 'Example Movie', ['de'], ['en']],
        // a language inside a film's name is not a label
        ['The Italian Job', undefined, 'The Italian Job', [], []],
        ['The English Patient (1996)', undefined, 'The English Patient', [], []],
        // spellings found in the language field
        ['Film', ['English'], 'Film', ['en'], []],
        ['Film', ['Latino'], 'Film', ['es'], []],
        ['Film', ['eng, fr, esp'], 'Film', ['en', 'fr', 'es'], []],
        ['Film', ['ger (English subtitles)'], 'Film', ['de'], ['en']],
        ['Film', ['silent film, Danish intertitles subtitled in English'], 'Film', [], ['da', 'en']],
        ['Film', ['mul'], 'Film', [], []],
        ['Film', 5, '', [], []],
        [undefined, null, undefined, [], []],
    ];
    for (const [title, language, film, audio, subtitles] of cases) {
        assert.deepEqual(languagesOf({ title, language }, film), { audio, subtitles }, `${title} / ${language}`);
    }
});

test('finds the language of a subtitle file', () => {
    const cases = [['film.en.srt', 'eng'], ['a/film_German.srt', 'ger'], ['film.eng.sdh.srt', 'eng'], ['film.pt-BR.vtt', 'por'],
        ['film.srt', 'Language not stated'], ['film.asr.srt', 'ger', ['de']]];
    for (const [name, lang, audio = []] of cases) assert.equal(subtitleLanguage(name, audio), lang, name);
});

test('groups streams by language and puts unstated ones last', () => {
    const stream = (name, audio) => ({ name, description: '', language: { audio, subtitles: [] } });
    const names = labelled([stream('a', []), stream('b', ['en']), stream('c', ['hi']), stream('d', ['en'])]).map(({ name }) => name);
    assert.deepEqual(names, ['🔊 English • b', '🔊 English • d', '🔊 Hindi • c', '🔊 Language not stated • a']);
});
