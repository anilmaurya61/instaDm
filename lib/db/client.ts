import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/app/generated/prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
};

function createPrismaClient() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL environment variable is required");
  }

  // Small pools + a fast idle drain let Neon pooled actually suspend between
  // polls instead of holding warm connections at 0.02 CU. The dashboard pool is
  // 5 because its stats aggregation fires ~16 queries in parallel, so they run
  // in ~4 waves — a few hundred ms slower on cold loads, in exchange for much
  // shorter Neon wake windows.
  const isWorker = process.env.WORKER === "true" || process.env.ROLE === "worker";
  // The worker runs createDMWorker()'s concurrency (2) handlers plus the
  // heartbeat and comment reconciler. A pool smaller than the handler count
  // makes bursty traffic queue inside pg-pool: each waiter blocks for the full
  // connectionTimeoutMillis (30s) and then fails with the opaque
  // "timeout exceeded when trying to connect", which is what turned a burst of
  // inbound DMs into failed jobs. One spare connection covers the timers, and
  // the 60s idle drain still lets Neon suspend between bursts. Kept tight on
  // purpose — the worker host has 256MB.
  const poolMax = isWorker ? 3 : 5;
  // Worker jobs arrive in bursts with long gaps between them, so a 5s idle
  // drain closed the pooled connection after almost every job and the next
  // comment had to pay a fresh TCP/TLS handshake to the pooler — on a database
  // that has to wake a compute first, that handshake is what runs into the 30s
  // connect timeout and logs "Failed to record worker failure: Connection
  // terminated due to connection timeout". Keeping the connection warm across
  // the gaps lets the wake-up happen inside a query instead. The web app keeps
  // the short drain: its requests already arrive back to back.
  const idleTimeoutMillis = isWorker ? 60_000 : 5_000;

  // Neon pooled compute suspends when idle — wake-up can take 5-15s. A 10s
  // connection timeout fires before the compute is ready and surfaces as
  // "Connection terminated due to connection timeout" from pg. 30s gives the
  // cold start enough headroom while still failing fast on a real outage.
  const connectionTimeoutMillis = 30_000;

  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString: databaseUrl,
      connectionTimeoutMillis,
      idleTimeoutMillis,
      // Detect a connection the network dropped while it sat idle instead of
      // discovering it on the next job.
      keepAlive: true,
      // See above: 5 keeps the dashboard's parallel aggregation to ~4 waves
      // while staying well within Neon's connection budget.
      max: poolMax,
    }),
  });
}

export function getPrisma(): PrismaClient {
  if (!globalForPrisma.prisma) {
    globalForPrisma.prisma = createPrismaClient();
  }

  return globalForPrisma.prisma;
}

export const prisma = new Proxy({} as PrismaClient, {
  get(_target, prop, receiver) {
    return Reflect.get(getPrisma(), prop, receiver);
  },
});

export function isTransientDbError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /Connection terminated due to connection timeout/i.test(message) ||
    /connection timeout/i.test(message) ||
    /Can't reach database server/i.test(message) ||
    /connect ETIMEDOUT/i.test(message) ||
    /ConnectionResetError/i.test(message) ||
    // Neon's pooler gives up on the handshake when the compute behind it is
    // waking, and pg hands that back as SQLSTATE 08P01 "Authentication timed
    // out". It is a cold-start symptom, not a credentials problem: the same
    // connection string works on the next attempt.
    /Authentication timed out/i.test(message) ||
    // A socket the pooler closed while the connection sat idle in our pool.
    /Connection terminated unexpectedly/i.test(message) ||
    /ECONNRESET/i.test(message)
  );
}

export async function withDbRetry<T>(
  fn: () => Promise<T>,
  retries = 1,
  delayMs = 800,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (retries > 0 && isTransientDbError(error)) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return withDbRetry(fn, retries - 1, delayMs * 2);
    }
    throw error;
  }
}
