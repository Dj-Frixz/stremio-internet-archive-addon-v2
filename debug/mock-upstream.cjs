// Loaded only by the HTTP integration tests. Network traffic to providers is mocked.
const { appendFileSync, existsSync } = require('node:fs');
const { setTimeout: sleep } = require('node:timers/promises');
globalThis.fetch = async (value) => {
    const url = new URL(value);
    appendFileSync(process.env.TEST_CALLS, JSON.stringify([Date.now(), url.href]) + '\n');
    if (url.hostname.endsWith('strem.io')) {
        const name = url.pathname.split('/').pop();
        return Response.json({ meta: { name, year: '1999', runtime: '80 min' } });
    }
    while (!existsSync(process.env.TEST_CALLS + '.release')) await sleep(10);
    await sleep(20);
    if (url.pathname.startsWith('/services/')) {
        const title = url.searchParams.get('user_query').match(/title:"([^"]+)"/)[1];
        return Response.json({
            response: { body: { hits: { hits: [{ fields: { title, identifier: title } }] } } },
        });
    }
    return Response.json({ result: [{ name: 'file.mp4', length: 4800 }] });
};
