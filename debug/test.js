const tests = require('./tests.json');
const { schedule } = require('../request-manager');
const { fetchMovieStreams, fetchSeriesStreams } = require('../stream-handlers');

const archiveChecks = new Map();

async function checkArchiveItem(identifier) {
    const url = `https://archive.org/metadata/${encodeURIComponent(identifier)}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404 || response.status === 410) {
            return `Archive.org returned HTTP ${response.status}`;
        }
        throw new Error(`Archive.org metadata returned HTTP ${response.status}`);
    }

    const item = await response.json();
    if (item?.is_dark === true) return 'the Archive.org item was taken offline';
    if (item && !Array.isArray(item) && Object.keys(item).length === 0) {
        return 'Archive.org has no metadata for this item';
    }
    if (item?.metadata?.identifier !== identifier) {
        throw new Error('Archive.org returned unexpected item metadata');
    }
    return null;
}

function checkOnce(identifier) {
    if (!archiveChecks.has(identifier)) {
        archiveChecks.set(identifier, schedule(() => checkArchiveItem(identifier)));
    }
    return archiveChecks.get(identifier);
}

async function runTest(test) {
    const label = `"${test.name}" (${test.id})`;
    try {
        const unavailable = await checkOnce(test.identifier);
        if (unavailable) {
            console.log(`SKIP - ${label}: ${unavailable} (${test.identifier})`);
            return 'skipped';
        }

        const lookup = { movie: fetchMovieStreams, series: fetchSeriesStreams }[test.type];
        if (!lookup) throw new Error(`Unknown type: ${test.type}`);

        const { streams } = await lookup(test.id, { query: true });
        const identifiers = streams.map(stream => stream.url?.split('/')[4]).filter(Boolean);
        if (identifiers.includes(test.identifier)) {
            console.log(`PASS - ${label}`);
            return 'passed';
        }

        console.log(`FAIL - ${label}`);
        console.log('  Expected to find:', test.identifier);
        console.log('  In streams:', [...new Set(identifiers)].join(', ') || '<no streams found>');
    } catch (error) {
        console.error(`FAIL - ${label}: ${error.message}`);
    }
    return 'failed';
}

async function main() {
    const args = process.argv.slice(2);
    const selected = args.length ? args.map(index => tests[Number(index)]) : tests;
    if (selected.some(test => !test)) throw new Error('Unknown test index');

    const results = await Promise.all(selected.map(runTest));
    const counts = { passed: 0, skipped: 0, failed: 0 };
    for (const result of results) counts[result]++;
    console.log(`${counts.passed} passed, ${counts.skipped} skipped, ${counts.failed} failed`);
    process.exitCode = counts.failed ? 1 : 0;
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
