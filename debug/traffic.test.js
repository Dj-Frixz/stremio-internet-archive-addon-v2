const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const os = require('node:os');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

for (const shared of [false, true])
    test(
        shared
            ? 'two HTTP servers share Redis admission and Archive pacing'
            : 'HTTP queue coalesces, rejects and caches',
        { skip: shared && !process.env.TEST_REDIS_URL },
        async (t) => {
            const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ia-test-'));
            t.after(() => fs.rm(dir, { recursive: true, force: true }));
            const calls = path.join(dir, 'requests');
            const start = () =>
                new Promise((resolve, reject) => {
                    const child = spawn(
                        process.execPath,
                        ['--require', './debug/mock-upstream.cjs', 'server.js'],
                        {
                            env: {
                                ...process.env,
                                PORT: '0',
                                TEST_CALLS: calls,
                                CACHE_REDIS_URL: shared ? process.env.TEST_REDIS_URL : '',
                                LOOKUP_CAPACITY: '2',
                                LOOKUP_WORKERS: '1',
                                LOOKUP_WAIT_MS: '5',
                                ARCHIVE_INTERVAL_MS: '80',
                                NEW_LOOKUPS_PER_MINUTE: '1',
                                TRUST_PROXY_HOPS: '1',
                            },
                        },
                    );
                    child.on('error', reject);
                    child.stderr.on('data', (data) => process.stderr.write(data));
                    child.once('exit', (code) => reject(Error('test server exited ' + code)));
                    t.after(() => child.kill());
                    child.stdout.on('data', (chunk) => {
                        const port = chunk.toString().match(/port (\d+)/)?.[1];
                        if (port) resolve('http://127.0.0.1:' + port);
                    });
                });
            const first = await start(),
                second = shared ? await start() : first;
            await sleep(shared ? 600 : 5);
            const base = Date.now().toString().slice(-10);
            const request = async (server, id, ip) => {
                const r = await fetch(server + '/stream/movie/tt' + id + '.json', {
                    headers: { 'x-forwarded-for': ip },
                });
                const body = await r.json();
                if (body.streams[0]?.externalUrl) {
                    assert.match(r.headers.get('cache-control'), /max-age=0/);
                    assert.equal(body.streams[0].externalUrl, 'https://github.com/Dj-Frixz/stremio-internet-archive-addon-v2/blob/public-traffic-controls/README.md#local-installation');
                }
                return body.streams[0];
            };
            const burst = await Promise.all(
                Array.from({ length: 100 }, (_, i) => request(i % 2 ? first : second, base, base + 'a')),
            );
            assert(burst.every((s) => s?.name.endsWith('Searching') || s?.url));
            assert.match((await request(second, base + '1', base + 'a')).description, /again in a minute/);
            await request(first, base + '1', base + 'b');
            assert.match(
                (await request(second, base + '2', base + 'c')).description,
                /busy right now/,
            );
            await fs.writeFile(calls + '.release', '');
            for (let i = 0; i < 80; i++) {
                if ((await request(second, base, base + 'a'))?.url) break;
                await sleep(50);
            }
            assert((await request(first, base, base + 'a')).url);
            const log = (await fs.readFile(calls, 'utf8')).trim().split('\n').map(JSON.parse);
            assert.equal(log.filter(([, u]) => u.includes('/meta/movie/tt' + base + '.json')).length, 1);
            const archive = log.filter(([, u]) => u.includes('archive.org'));
            assert(archive.length >= 3);
            for (let i = 1; i < archive.length; i++) assert(archive[i][0] - archive[i - 1][0] >= 70);
        },
    );

test('100 Archive calls honor concurrent and start-rate limits; a 429 delays the next call', async () => {
    process.env.ARCHIVE_INTERVAL_MS = '10';
    process.env.ARCHIVE_CONCURRENCY = '2';
    process.env.ARCHIVE_BACKOFF_MS = '20';
    delete process.env.CACHE_REDIS_URL;
    const { archiveRequest } = require('../traffic');
    let active = 0,
        peak = 0;
    const starts = [];
    await Promise.all(
        Array.from({ length: 100 }, () =>
            archiveRequest(async (headers) => {
                starts.push(Date.now());
                peak = Math.max(peak, ++active);
                await sleep(20);
                await headers(200, null);
                active--;
            }),
        ),
    );
    assert(peak <= 2);
    for (let i = 1; i < starts.length; i++) assert(starts[i] - starts[i - 1] >= 9);
    await archiveRequest((headers) => headers(429, '1'));
    const pausedAt = Date.now();
    await archiveRequest((headers) => headers(200, null));
    assert(Date.now() - pausedAt >= 990);
});
