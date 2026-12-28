import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { clickHouse } from "../src/clickhouse.js";
import { historySchema, migrate, schema } from "../src/clickhouse-schema.js";

const enabled = { HM_CLICKHOUSE_COLD_AFTER_DAYS: "3" };

test("optional S3 moves only spans, retaining the original expiry, durability and replicated dedup", () => {
  for (const layout of [{}, { HM_CLICKHOUSE_SHARDS: '[["https://a","https://b"]]' }]) {
    const [local, ...other] = schema(layout);
    const [tiered, ...unchanged] = schema({ ...layout, ...enabled });
    assert.deepEqual(other, unchanged);
    assert.deepEqual(historySchema(layout), historySchema({ ...layout, ...enabled }));
    assert.doesNotMatch(local, /TO VOLUME|storage_policy/);
    assert.match(tiered, /toIntervalDay\(retention_days\) DELETE, toDateTime\(start\) \+ toIntervalDay\(3\) TO VOLUME 'cold'/);
    assert.match(tiered, /storage_policy = 'pulserill_tiered', allow_remote_fs_zero_copy_replication = 0/);
    assert.match(tiered, /fsync_after_insert = 1, fsync_part_directory = 1/);
  }
  for (const bad of ["90", "03", "1.5", "-1", "3 OR 1=1"])
    assert.throws(() => schema({ HM_CLICKHOUSE_COLD_AFTER_DAYS: bad }), /Invalid HM_CLICKHOUSE_COLD_AFTER_DAYS/);
});

test("upgrade attaches cold policy before TTL, skips repeat materialization, and allows disabling moves", async () => {
  const apply = async (ddl: string, days: string) => {
    const statements: string[] = [];
    await migrate({
      ...clickHouse("migrate", { HM_CLICKHOUSE_URL: "http://localhost" }),
      async query<T>() { return [{ ddl }] as T[]; },
      async command(sql) { statements.push(sql); },
    }, { HM_CLICKHOUSE_COLD_AFTER_DAYS: days });
    return statements.filter(sql => sql.startsWith("ALTER TABLE spans"));
  };
  const local = schema({})[0], tiered = schema(enabled)[0];
  const changed = await apply(local,"3");
  assert.match(changed.at(-2)!, /MODIFY SETTING .*storage_policy/);
  assert.match(changed.at(-1)!, /MODIFY TTL .*TO VOLUME 'cold'/);
  assert.equal((await apply(tiered,"3")).some(sql => sql.includes("MODIFY TTL")), false);
  assert.match((await apply(tiered,"5")).at(-1)!, /toIntervalDay\(5\)/);
  const disabled = await apply(tiered,"0");
  assert.match(disabled.at(-1)!, /MODIFY TTL .*toIntervalDay\(retention_days\)$/);
  assert(!disabled.some(sql => sql.includes("storage_policy")));
});

test("cold storage uses server credentials and separate replica prefixes", () => {
  const xml = readFileSync("deploy/clickhouse-cold.xml", "utf8");
  assert.match(xml, /<move_factor>0<\/move_factor>/);
  assert.match(xml, /<default><disk>default<\/disk><\/default>/);
  assert.match(xml, /<use_environment_credentials>1<\/use_environment_credentials>/);
  assert.doesNotMatch(xml, /access_key/);
  assert.match(readFileSync("deploy/scale/cold.yaml", "utf8"), /https:.*PULSERILL_COLD_PREFIX.*PULSERILL_NODE/);
});
