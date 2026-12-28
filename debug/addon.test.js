const assert = require('node:assert/strict');
const test = require('node:test');

process.env.CACHE_ENABLED = 'true';
delete process.env.CACHE_REDIS_URL;
process.env.CACHE_STALE_AFTER_SECONDS = '0';
process.env.UPSTREAM_CONCURRENCY = '1';
process.env.ARCHIVE_INTERVAL_MS = '2';
process.env.ARCHIVE_BACKOFF_MS = '10';

const addon = require('../addon');

const movie = { name: 'Example Movie', year: '1985', runtime: '80 min' };
const episode = { season: 1, episode: 1, name: 'Pilot' };
const series = { name: 'Example Series', year: '1985', videos: [episode] };
const video = { name: 'S01E01.Pilot.mp4', length: 4800, size: '500000000' };

function searchResults(...identifiers) {
    const hits = identifiers.map(identifier => ({ fields: { identifier, title: 'Example Series' } }));
    return Response.json({ response: { body: { hits: { hits } } } });
}

function stubUpstream(t, { meta = movie, search, files }) {
    return t.mock.method(globalThis, 'fetch', async value => {
        const url = new URL(value);
        if (url.hostname === 'v3-cinemeta.strem.io') {
            return Response.json({ meta });
        }
        assert.equal(url.hostname, 'archive.org');
        if (url.pathname.startsWith('/services/search/')) {
            return search(url);
        }
        assert.match(url.pathname, /^\/metadata\/[^/]+\/files$/);
        return files(url.pathname.split('/')[2]);
    });
}

test('coalesces concurrent lookups and caches the stream result', { timeout: 3000 }, async t => {
    const fetch = stubUpstream(t, {
        search: () => searchResults('cached-movie'),
        files: () => Response.json({ result: [video] }),
    });
    const lookup = () => addon.get('stream', 'movie', 'tt9000010');
    const [result, duplicate] = await Promise.all([lookup(), lookup()]);
    assert.equal(result.streams.length, 1);
    assert.match(result.streams[0].url, /\/cached-movie\//);
    assert.deepEqual(duplicate, result);
    assert.deepEqual(await lookup(), result);
    assert.equal(fetch.mock.callCount(), 4);
});

test('labels streams and subtitle files with their language', { timeout: 3000 }, async t => {
    stubUpstream(t, {
        meta: { ...movie, name: 'Labelled Movie' },
        search: () => Response.json({ response: { body: { hits: { hits: [
            { fields: { identifier: 'no-language', title: 'Labelled Movie' } },
            { fields: { identifier: 'german', title: 'Labelled Movie', language: ['ger'] } },
            { fields: { identifier: 'dubbed', title: 'Labelled Movie (1985) Spanish Dubbed', language: ['eng'] } },
        ] } } } }),
        files: identifier => Response.json({ result: [video, ...(identifier === 'german' ? [{ name: 'movie.fr.srt' }, { name: 'movie.srt' }] : [])] }),
    });
    const { streams } = await addon.get('stream', 'movie', 'tt9000020');
    const labels = Object.fromEntries(streams.map(stream => [stream.url.split('/')[4], stream.name.split(' • ')[0]]));
    assert.deepEqual(labels, { german: '🔊 German', dubbed: '🔊 Spanish', 'no-language': '🔊 Language not stated' });
    assert.match(streams.at(-1).url, /\/no-language\//);
    const german = streams.find(stream => stream.url.includes('/german/'));
    assert.deepEqual(german.subtitles.map(subtitle => subtitle.lang), ['fre', 'Language not stated']);
    assert.ok(streams.every(stream => !('language' in stream)));
});

test('uses broader episode search when narrow results have no matching file', { timeout: 3000 }, async t => {
    const queries = [];
    stubUpstream(t, {
        meta: series,
        search: url => {
            const query = url.searchParams.get('user_query');
            queries.push(query);
            return searchResults(query.includes('*season*1') ? 'narrow-series' : 'broad-series');
        },
        files: identifier => Response.json({
            result: [identifier === 'narrow-series' ? { ...video, name: 'Intro.mp4' } : video],
        }),
    });
    const { streams } = await addon.get('stream', 'series', 'tt9000020:1:1');
    assert.equal(streams.length, 1);
    assert.match(streams[0].url, /\/broad-series\//);
    assert.equal(queries.length, 2);
    assert.match(queries[0], /title:"example\*series\*season\*1"/);
    assert.match(queries[1], /title:\("example\*series" OR \*example\*series\*\)/);
});

test('matches the correct part when an upload uses continuous episode numbering', { timeout: 3000 }, async t => {
    stubUpstream(t, {
        meta: {
            ...series,
            genres: ['Animation'],
            videos: [{ ...episode, name: 'The Pilot (Part 2)' }],
        },
        search: url => url.searchParams.get('user_query').includes('animated series')
            ? searchResults('complete-series') : searchResults(),
        files: () => Response.json({ result: [
            { ...video, name: 'EP62 - The Pilot.mp4' },
            { ...video, name: 'EP63 - The Pilot Pt. 2.mp4' },
        ] }),
    });
    const { streams } = await addon.get('stream', 'series', 'tt9000040:1:1');
    assert.deepEqual(streams.map(stream => stream.url), [
        'https://archive.org/download/complete-series/EP63 - The Pilot Pt. 2.mp4',
    ]);
});

test('retries a failed Archive request and caches a successful empty response', { timeout: 3000 }, async t => {
    let searches = 0;
    const fetch = stubUpstream(t, {
        meta: { ...movie, name: "Retry Movie" },
        search: () => {
            searches += 1;
            return searches === 1 ? new Response(null, { status: 429 }) : searchResults();
        },
        files: () => assert.fail('An empty search must skip file requests'),
    });
    const lookup = () => addon.get('stream', 'movie', 'tt9000030');
    assert.deepEqual(await lookup(), { streams: [] });
    assert.deepEqual(await lookup(), { streams: [] });
    assert.deepEqual(await lookup(), { streams: [] });
    assert.equal(searches, 3);
    assert.equal(fetch.mock.callCount(), 4);
});

test('opening a numbered sibling reuses the series metadata and matched upload',async t => {
    const fetch = stubUpstream(t,{
        meta:{...series,name:'Sibling Series',videos:[episode,{season:1,episode:2,name:'Second'}]},
        search:() => searchResults('sibling-season-1'),
        files:() => Response.json({result:[video,{...video,name:'S01E02.Second.mp4'}]}),
    });
    await addon.get('stream','series','tt9000050:1:1');
    const before = fetch.mock.callCount();
    const result = await addon.get('stream','series','tt9000050:1:2');
    assert.match(result.streams[0].url,/S01E02/);
    assert.equal(fetch.mock.callCount(),before);
});
