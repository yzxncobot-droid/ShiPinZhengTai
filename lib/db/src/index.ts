import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

const { Pool } = pg;

const connectionString =
  process.env.NEON_DATABASE_URL ??
  process.env.NETLIFY_DATABASE_URL ??
  process.env.DATABASE_URL;

if (!connectionString) {
  // Don't crash at module load — the server needs to start so health checks
  // work and the error is visible in logs. initDatabase() in index.ts will
  // catch the connection failure and retry/shutdown gracefully.
  // eslint-disable-next-line no-console
  console.error(
    "[DB] WARNING: NEON_DATABASE_URL (or DATABASE_URL) is not set. " +
      "The server will start but database operations will fail until a connection string is provided.",
  );
}

function createMockDb(): any {
  const makeChain = (result: any[] = []): any => {
    const fn: any = () => makeChain(result);
    return new Proxy(fn, {
      get(_target, prop) {
        if (prop === "then") {
          return (resolve: (v: any) => void, reject: (e: any) => void) =>
            Promise.resolve(result).then(resolve, reject);
        }
        if (prop === "catch") {
          return (reject: (e: any) => void) => Promise.resolve(result).catch(reject);
        }
        if (prop === "finally") {
          return (cb: () => void) => Promise.resolve(result).finally(cb);
        }
        if (prop === "execute") return async () => ({ rows: [] });
        if (prop === "transaction") return async (cb: (tx: any) => Promise<any>) => cb(createMockDb());
        if (prop === "query") {
          return new Proxy(
            {},
            {
              get: () => ({
                findMany: async () => [],
                findFirst: async () => null,
              }),
            },
          );
        }
        if (prop === "select") {
          return (fields?: Record<string, any>) => {
            if (fields && typeof fields === "object" && !Array.isArray(fields)) {
              const entries = Object.entries(fields);
              const isAggregateOnly =
                entries.length > 0 &&
                entries.every(
                  ([, val]) =>
                    val &&
                    typeof val === "object" &&
                    "queryChunks" in val &&
                    !("table" in val) &&
                    !("columnType" in val),
                );
              if (isAggregateOnly) {
                const aggRow = Object.fromEntries(entries.map(([k]) => [k, 0]));
                return makeChain([aggRow]);
              }
            }
            return makeChain([]);
          };
        }
        if (prop === "groupBy") {
          return () => makeChain([]);
        }
        if (prop === "values") {
          return (vals: any) => makeChain(Array.isArray(vals) ? vals : [vals ?? {}]);
        }
        return makeChain(result);
      },
      apply(_target, _thisArg, _args) {
        return makeChain(result);
      },
    });
  };
  return makeChain([]);
}

let pool: pg.Pool;
let db: ReturnType<typeof drizzle<typeof schema>>;

if (connectionString) {
  const isServerless = Boolean(
    process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.VERCEL,
  );
  pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false }, // required for Neon PostgreSQL
    max: Number(process.env.DB_POOL_MAX ?? (isServerless ? 5 : 15)),
    idleTimeoutMillis: isServerless ? 10_000 : 30_000,
    connectionTimeoutMillis: 15_000,
  });
  db = drizzle(pool, {
    schema,
    logger: false,
  });
} else {
  const mockClient = {
    query: async () => ({ rows: [] }),
    release: () => {},
  };
  pool = {
    query: async () => ({ rows: [] }),
    connect: async () => mockClient,
    end: async () => {},
    on: () => pool,
  } as unknown as pg.Pool;
  db = createMockDb();
}

export { pool, db };
export * from "./schema";
