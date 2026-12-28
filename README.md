# Internet Archive for Stremio

Find Archive.org video files for movies and TV episodes by IMDb ID. Stremio plays files directly from Archive.org. Availability, rights and file quality vary by upload.

Each stream starts with its audio language, such as "🔊 German". It comes from the title when that names one ("Spanish Dubbed", "[Hindi]"), otherwise from the language the uploader entered. Streams in the same language stand together, and uploads without a stated language come last.

## Local installation

Install Node.js 24 and Git. In PowerShell, Terminal or a Linux shell:

```sh
git clone --branch public-traffic-controls https://github.com/Dj-Frixz/stremio-internet-archive-addon-v2.git
cd stremio-internet-archive-addon-v2
npm ci
npm start
```

Open http://127.0.0.1:7000 and choose **Install in Stremio** or paste http://127.0.0.1:7000/manifest.json into Stremio Desktop's addon search. Keep the terminal open while using the addon. This address works on the computer running Node. Running locally gives you your own queue, cache and upstream budget. Archive can still throttle your connection. The default cache lives in memory and clears on restart.

## Public hosting

Deploy the included Render Blueprint from this branch in your own Render workspace. It requests a free Docker web service and free private Key Value instance. Open the web service's **Logs** tab for runtime output. Free web services sleep after inactivity, so a first visit can be slow. Free Key Value data can disappear on restart. The worker needs a running Node process to drain the queue.

Use the public HTTPS homepage to install. The Docker image runs `node server.js` and honors `PORT`. For another host, set `CACHE_REDIS_URL` to a private Redis database shared by all replicas behind the same outbound IP. Use a dedicated database and leave memory headroom for the queue. With Redis unavailable, cold requests receive a busy notice. Without a configured Redis URL, use one replica. Only set `TRUST_PROXY_HOPS` when the trusted proxy topology is known and clients cannot connect around it (default 0).

## Traffic and cache defaults

| Setting | Default | Meaning |
| --- | ---: | --- |
| CACHE_STREAM_TTL | 604800 s | Positive stream response, with expiry jitter |
| CACHE_STALE_AFTER_SECONDS | 86400 s | Recently used positive responses become eligible for idle refresh |
| CACHE_NEGATIVE_TTL | 600 s | Confirmed empty result |
| CACHE_SEARCH_TTL | 21600 s | Nonempty Archive search |
| CACHE_ARCHIVE_FILES_TTL | 259200 s | File lists and positive sibling hints |
| CACHE_CINEMETA_TTL | 86400 s | Successful Cinemeta metadata by host, type and IMDb ID |
| NEW_LOOKUPS_PER_MINUTE | 15 | Distinct cold jobs per client per minute |
| LOOKUP_WORKERS / LOOKUP_CAPACITY | 2 / 40 | Concurrent builds / total admitted jobs |
| LOOKUP_WAIT_MS / LOOKUP_LIFETIME_MS | 4500 / 300000 | Initial wait / maximum job age |
| ARCHIVE_CONCURRENCY / ARCHIVE_INTERVAL_MS | 2 / 500 | Maximum active Archive calls / minimum start spacing |
| ARCHIVE_BACKOFF_MS | 60000 | Initial throttling cooldown; Retry-After can extend it |

Pending duplicates return a queued notice immediately. Cold lookups rejected for quota or capacity receive a separate notice. Select either notice for local installation instructions. Reopen the title later to check for results. Cache hits bypass admission. The idle worker considers at most one recently used stale entry per minute. All Archive searches and file-list requests share the same upstream budget.

## Tests and logs

Run `npm test` for deterministic tests. Set `TEST_REDIS_URL` to a dedicated scratch Redis database to also exercise two independent HTTP servers. Run `npm run autotest` for the ten original live fixtures. Each fixture records a copy selected by manually comparing uploads when the fixture was written. A pass means that copy was found among the results. Resolution, encode quality and playback are outside the assertion. The preflight checks each exact Archive item; an item confirmed missing or dark is skipped. Upstream errors and missing expected streams fail the test. The tests generate real metadata traffic and do not download movies.

The server emits aggregate metrics once per minute: cache hits, misses, Archive request starts, cooldowns and each admission notice. Compare deltas between reports. For user reports, include the IMDb ID, season/episode, approximate time and the warning text or unexpected upload identifier.
