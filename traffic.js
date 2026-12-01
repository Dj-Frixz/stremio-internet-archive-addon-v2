const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { getClient } = require('./cache');
const { increment } = require('./metrics');

function setting(name, fallback) {
    const n = Number(process.env[name] ?? fallback);
    if (!Number.isSafeInteger(n) || n < 1) throw Error('Invalid setting ' + name);
    return n;
}
const context = new AsyncLocalStorage();
const interval = setting('ARCHIVE_INTERVAL_MS', 500);
const concurrency = setting('ARCHIVE_CONCURRENCY', 2);
const backoff = setting('ARCHIVE_BACKOFF_MS', 60000);
const quota = setting('NEW_LOOKUPS_PER_MINUTE', 15);
const capacity = setting('LOOKUP_CAPACITY', 40);
const workers = setting('LOOKUP_WORKERS', 2);
const waitMs = setting('LOOKUP_WAIT_MS', 4500);
const lifetime = setting('LOOKUP_LIFETIME_MS', 300000);
const prefix = 'ia:traffic:v1:';
const shared = !!process.env.CACHE_REDIS_URL && process.env.CACHE_ENABLED !== 'false';
function redis() {
    const client = getClient();
    if (client?.status !== 'ready') throw Error('Traffic coordinator unavailable');
    return client;
}
function withClient(req, run) {
    const forwarded = String(req.headers['x-forwarded-for'] || '')
        .split(',')
        .map((s) => s.trim());
    const hops = Number(process.env.TRUST_PROXY_HOPS || 0);
    const ip =
        (Number.isInteger(hops) && hops > 0 && forwarded.at(-hops)) || req.socket.remoteAddress || 'local';
    return context.run(createHash('sha256').update(ip).digest('hex'), run);
}
const notices = {
    queued: 'Your lookup is queued. Reopen this page later for the cached result.',
    quota: 'Too many new lookups from your connection. This lookup was not queued. Retry in a minute.',
    retry: 'The upstream lookup could not finish. Retry later.',
    full: 'The shared server is busy. This lookup was not queued. Retry later.',
};
function notice(reason) {
    increment(reason);
    return {
        streams: [
            {
                name: reason === 'queued' ? 'Internet Archive · Queued' : 'Internet Archive · Busy',
                description:
                    notices[reason] +
                    '\nOpen GitHub for local setup to bypass the shared server queue and user quota.',
                externalUrl:
                    'https://github.com/Dj-Frixz/stremio-internet-archive-addon-v2#local-installation',
            },
        ],
        cacheMaxAge: 0,
    };
}

// Redis scripts run atomically. Leases expire even if the worker process disappears.
const takeArchive = `
local t=redis.call('TIME'); local now=t[1]*1000+math.floor(t[2]/1000)
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now)
local nextAt=tonumber(redis.call('GET',KEYS[2]) or 0)
if nextAt>now then return nextAt-now end
if redis.call('EXISTS',KEYS[3])==1 then
 if redis.call('ZCARD',KEYS[1])>0 then return 100 end
 redis.call('SET',KEYS[4],ARGV[1],'PX',25000)
end
if redis.call('ZCARD',KEYS[1])>=tonumber(ARGV[2]) then return 100 end
redis.call('ZADD',KEYS[1],now+25000,ARGV[1])
redis.call('SET',KEYS[2],now+ARGV[3],'PX',ARGV[3])
return 0`;
const releaseProbe = `
if redis.call('GET',KEYS[2])==ARGV[1] then redis.call('DEL',KEYS[1],KEYS[2]) end`;
const pauseArchive = `
local t=redis.call('TIME'); local now=t[1]*1000+math.floor(t[2]/1000)
redis.call('SET',KEYS[2],1); redis.call('DEL',KEYS[3])
local old=tonumber(redis.call('GET',KEYS[1]) or 0)
local delay=math.max(old-now,tonumber(ARGV[1]))
redis.call('SET',KEYS[1],now+delay,'PX',delay)`;
let active = 0,
    nextStart = 0,
    failures = 0;
const deadline = new AsyncLocalStorage();
let probing = false;
async function archiveRequest(run) {
    const token = randomUUID();
    let probe = false;
    for (;;) {
        if (Date.now() >= (deadline.getStore()?.end ?? Infinity)) throw Error('Lookup expired');
        let delay;
        if (shared)
            delay = await redis().eval(
                takeArchive,
                4,
                prefix + 'http',
                prefix + 'next',
                prefix + 'paused',
                prefix + 'probe',
                token,
                concurrency,
                interval,
            );
        else {
            delay = Math.max(nextStart - Date.now(), active >= (probing ? 1 : concurrency) ? 50 : 0);
            if (!delay) {
                probe = probing;
                active++;
                nextStart = Date.now() + interval;
            }
        }
        if (!delay) break;
        if (Date.now() + delay >= (deadline.getStore()?.end ?? Infinity))
            throw Error('Archive cooldown exceeds job lifetime');
        await sleep(Math.min(delay, 1000));
    }
    try {
        increment('archiveRequests');
        return await run(async (status, retryAfter) => {
            if (status === 429 || status === 503 || status === 502 || status === 504) {
                failures = Math.min(5, failures + 1);
                const retry =
                    retryAfter == null
                        ? 0
                        : /^\d+$/.test(retryAfter)
                          ? Number(retryAfter) * 1000
                          : Date.parse(retryAfter) - Date.now();
                const ms = Math.ceil(
                    Math.max(retry || 0, backoff * 2 ** (failures - 1) * (1 + Math.random() / 4)),
                );
                if (shared)
                    await redis().eval(
                        pauseArchive,
                        3,
                        prefix + 'next',
                        prefix + 'paused',
                        prefix + 'probe',
                        ms,
                    );
                else {
                    probing = true;
                    nextStart = Math.max(nextStart, Date.now() + ms);
                }
                increment('archivePauses');
            } else {
                if (shared) await redis().eval(releaseProbe, 2, prefix + 'paused', prefix + 'probe', token);
                else if (probe) probing = false;
                failures = 0;
            }
        });
    } finally {
        if (shared) await redis().zrem(prefix + 'http', token);
        else active--;
    }
}

const local = new Map(),
    clients = new Map();
const queue = prefix + 'queue',
    leases = prefix + 'leases';
const admit = `
local t=redis.call('TIME'); local now=t[1]*1000+math.floor(t[2]/1000)
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-ARGV[4])
if redis.call('ZSCORE',KEYS[1],ARGV[1]) then return 'joined' end
if redis.call('ZCARD',KEYS[1])>=tonumber(ARGV[3]) then return 'full' end
local rate=tonumber(ARGV[2]); local refill=60000/rate
local available=tonumber(redis.call('GET',KEYS[2]) or now)
local nextToken=math.max(now,available)+refill
if nextToken>now+60000 then return 'quota' end
redis.call('SET',KEYS[2],math.floor(nextToken),'PX',60000)
redis.call('ZADD',KEYS[1],now,ARGV[1]); return 'new'`;
const claim = `
local t=redis.call('TIME'); local now=t[1]*1000+math.floor(t[2]/1000)
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-ARGV[2])
redis.call('ZREMRANGEBYSCORE',KEYS[2],'-inf',now)
if redis.call('ZCARD',KEYS[2])>=tonumber(ARGV[1]) then return end
for _,k in ipairs(redis.call('ZRANGE',KEYS[1],0,-1)) do
 if redis.call('SET',KEYS[3]..k,ARGV[3],'PX',15000,'NX') then
 redis.call('ZADD',KEYS[2],now+15000,k)
 return {k,redis.call('ZSCORE',KEYS[1],k)} end end`;
const finish = `
if redis.call('GET',KEYS[3])~=ARGV[2] then return 0 end
redis.call('ZREM',KEYS[1],ARGV[1]); redis.call('ZREM',KEYS[2],ARGV[1])
redis.call('DEL',KEYS[3]); return 1`;
let build,
    running = 0,
    polling = false;
function configure(builder) {
    build = builder;
    if (shared) getClient();
    if (shared) setInterval(() => pump().catch(report), 3000).unref();
}
let lastError = '',
    lastReport = 0;
function report(err) {
    if (lastError !== err.message || Date.now() - lastReport > 30000) {
        console.warn('[traffic]', err.message);
        lastError = err.message;
        lastReport = Date.now();
    }
}
async function pump() {
    if (polling) return;
    polling = true;
    try {
        while (running < workers) {
            let job,
                token = randomUUID();
            if (shared) {
                const item = await redis().eval(
                    claim,
                    3,
                    queue,
                    leases,
                    prefix + 'owner:',
                    workers,
                    lifetime,
                    token,
                );
                if (!item) break;
                job = { key: item[0], at: Number(item[1]) };
            } else {
                job = [...local.values()].find((j) => !j.started);
                if (!job) break;
                job.started = true;
            }
            running++;
            execute(job, token)
                .catch(report)
                .finally(() => {
                    running--;
                    pump().catch(report);
                });
        }
    } finally {
        polling = false;
    }
}
async function execute(job, token) {
    const end = job.at + lifetime;
    const owner = prefix + 'owner:' + job.key;
    const heartbeat =
        shared &&
        setInterval(async () => {
            try {
                await redis().eval(
                    "if redis.call('GET',KEYS[1])==ARGV[1] then redis.call('PEXPIRE',KEYS[1],15000); local t=redis.call('TIME'); redis.call('ZADD',KEYS[2],t[1]*1000+math.floor(t[2]/1000)+15000,ARGV[2]) end",
                    2,
                    owner,
                    leases,
                    token,
                    job.key,
                );
            } catch (e) {
                report(e);
            }
        }, 5000);
    try {
        const result =
            Date.now() >= end
                ? notice('retry')
                : await deadline.run({ end, owner, token }, () => build(job.key));
        job.resolve?.(result);
    } catch (e) {
        job.resolve?.(notice('retry'));
        report(e);
    } finally {
        if (shared) {
            clearInterval(heartbeat);
            await redis().eval(finish, 3, queue, leases, owner, job.key, token);
        } else local.delete(job.key);
    }
}
async function lookup(key, cached) {
    const client = context.getStore();
    if (!client) return build(key); // CLI tests and direct SDK consumers wait for completion.
    try {
        let state, job;
        if (shared)
            state = await redis().eval(
                admit,
                2,
                queue,
                prefix + 'quota:' + client,
                key,
                quota,
                capacity,
                lifetime,
            );
        else {
            job = local.get(key);
            if (job) return notice('queued');
            if (local.size >= capacity) return notice('full');
            const now = Date.now();
            for (const [id, available] of clients) if (available <= now) clients.delete(id);
            const nextToken = Math.max(now, clients.get(client) || 0) + 60000 / quota;
            if (nextToken > now + 60000) return notice('quota');
            clients.set(client, nextToken);
            let resolve;
            const promise = new Promise((r) => {
                resolve = r;
            });
            job = { key, at: now, promise, resolve };
            local.set(key, job);
        }
        if (state === 'joined') return notice('queued');
        if (state === 'quota' || state === 'full') return notice(state);
        await pump();
        if (job) {
            let timer;
            try {
                return (
                    (await Promise.race([
                        job.promise,
                        new Promise((r) => {
                            timer = setTimeout(() => r(null), waitMs);
                        }),
                    ])) || notice('queued')
                );
            } finally {
                clearTimeout(timer);
            }
        }
        const end = Date.now() + waitMs;
        do {
            const hit = await cached(key);
            if (hit) return hit.data;
            if ((await redis().zscore(queue, key)) === null)
                return (await cached(key))?.data || notice('retry');
            await sleep(Math.min(125, Math.max(1, end - Date.now())));
        } while (Date.now() < end);
        return notice('queued');
    } catch (e) {
        report(e);
        return notice('full');
    }
}
async function idle() {
    if (running || local.size || nextStart > Date.now()) return false;
    return !shared || !(await redis().exists(queue, prefix + 'next', leases));
}
function canRetry() {
    return Date.now() < (deadline.getStore()?.end || 0);
}
module.exports = { canRetry, archiveRequest, withClient, configure, lookup, idle };

module.exports.refresh = async function refresh(key) {
    if (!(await idle())) return;
    if (shared) {
        // Only enqueue maintenance into an empty queue, and deduplicate refreshes across replicas.
        await redis().eval(
            `
          if redis.call('EXISTS',KEYS[1])==1 then return end
          if redis.call('SET',KEYS[2],1,'EX',3600,'NX') then
            local t=redis.call('TIME'); redis.call('ZADD',KEYS[1],t[1]*1000+math.floor(t[2]/1000),ARGV[1])
          end`,
            2,
            queue,
            prefix + 'refresh:' + key,
            key,
        );
    } else local.set(key, { key, at: Date.now() });
    await pump();
};

module.exports.commitResponse = async function commitResponse(key, value, ttl, ordinaryWrite) {
    const job = deadline.getStore();
    if (job && Date.now() >= job.end) return;
    if (!job || !shared) {
        await ordinaryWrite(key, value, ttl);
        return;
    }
    await redis().eval(
        `
      if redis.call('GET',KEYS[1])==ARGV[1] then
        redis.call('SET',KEYS[2],ARGV[2],'EX',ARGV[3])
      end`,
        2,
        job.owner,
        key,
        job.token,
        JSON.stringify(value),
        ttl,
    );
};
