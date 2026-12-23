# Redis adapter

`redisAdapter(read,{info:true,commandStats:false,cache:false})` uses PING and narrow INFO sections for connected clients, memory and evictions. Opt-in commandstats exports total calls, CPU time and failed calls; server CPU time is **not** network command latency. Client wrappers supply real command duration/failures/reconnects and publisher/subscriber readiness. Cache hits/misses are enabled only for an actual cache; transport-only pub/sub reports cache-hit-rate Unsupported.

Use a dedicated ACL account permitting only PING and required INFO sections. Do not give the monitor write, key enumeration, CONFIG or queue management privileges. Subscriber readiness must come from the owning client's actual acknowledged subscription state; a successful PING does not prove it. Native Redis 8.0.5 disposable tests pass for INFO/PING, server outage and recovery. An application's live transport can supply its existing metrics without adding a queue or polling Redis on business requests.

Read the [shared executor contract](adapters.md) for cancellation, provenance, read-only permissions and capability states. [Testing and performance](testing-and-performance.md) provides the executable native acceptance harness. Never install grants/extensions automatically.
