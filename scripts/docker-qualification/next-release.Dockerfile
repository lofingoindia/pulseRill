# TEST ONLY. Derives a hypothetical next release from the candidate image so the
# update path is exercised with a real schema migration:
#   next     - the base schema + 1 (adds a table), version <base>-next
#   broken   - same migration, then the Console server exits before serving
ARG BASE=pulserill:1.0.0
FROM ${BASE} AS next
USER root
# Both compiled copies of the core: the operator CLI (dist/src) and the Console server (console/dist-server/src).
# The probe migration is one past the base image's newest migration. tsc ends the
# file with a sourceMappingURL comment and no newline, so start on a new line and
# check that both copies see it.
RUN next="$(node --input-type=module -e "import { migrations } from '/app/dist/src/migrations.js'; console.log(Math.max(...migrations.map((m) => m.version)) + 1)")" \
 && for f in /app/dist/src/migrations.js /app/console/dist-server/src/migrations.js; do \
      printf '\n%s\n' "migrations.push({ version: $next, sql: \"CREATE TABLE upgrade_probe_$next (id INTEGER PRIMARY KEY);\" });" >> "$f" \
   && node --input-type=module -e "import { migrations } from '$f'; if (Math.max(...migrations.map((m) => m.version)) !== $next) { console.error('probe migration not visible in $f'); process.exit(1); }"; done \
 && node -e "const f='/app/package.json',p=require(f);p.version+='-next';require('fs').writeFileSync(f,JSON.stringify(p,null,2))"
LABEL org.opencontainers.image.version="next"
USER node

FROM next AS broken
USER root
RUN printf '%s\n' 'import { configuration } from "../../src/config.js";' 'import { Store } from "../../src/store.js";' \
  'new Store(configuration()).close();' 'console.error("simulated startup failure after migration"); process.exit(1);' \
  > /app/console/dist-server/console/server/main.js
LABEL org.opencontainers.image.version="broken"
USER node
