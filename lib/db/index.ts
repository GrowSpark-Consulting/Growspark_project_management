/**
 * Server-side database access over a direct Postgres connection (Prisma 7 + node-postgres).
 *
 * - withUser(userId, fn): runs fn in one transaction as the signed-in user. The transaction switches
 *   to DB_USER_ROLE, a role that does not bypass row-level security, and sets the JWT claims that
 *   auth.uid() and auth.role() read. Every policy and rule trigger therefore applies exactly as it
 *   does for requests through Supabase today.
 * - withSystem(fn): runs fn in one transaction for server work done after the API has checked access
 *   (what the service-role client does today): as DB_SYSTEM_ROLE when set (the shared database's
 *   project_system, allowed by explicit policies), otherwise as the connection's own login.
 *
 * Settings for the shared database (all optional; unset keeps today's behaviour on Supabase):
 *   DB_SCHEMA               schema of the app's tables (project); Prisma models and the query layer follow it
 *   DB_USER_ROLE / DB_ANON_ROLE / DB_SYSTEM_ROLE   project_user / project_anon / project_system
 *   DB_STATEMENT_TIMEOUT_MS each request's statement timeout (8000 on the shared database)
 *
 * All settings are transaction-local, so a pooled connection never carries a user to the next request.
 * Server-only: importing this from a client component fails, because node-postgres needs Node.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { PrismaClient, Prisma } from './generated/client';
import { isFrontendOnly, refuseDataAccess } from '../frontend-mode';
import { isPageLoad } from './priority';

export type Tx = Prisma.TransactionClient;
export { Prisma };

const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_TIMEOUT_MS = 15_000;

type Options = { organizationId?: string; timeoutMs?: number };

const cache = globalThis as unknown as { __pmPrisma?: PrismaClient; __pmPool?: pg.Pool };

/** The connection pool, shared by Prisma and the query layer's fast transactions (one limit for both). */
function pool(): pg.Pool {
  if (!cache.__pmPool) {
    if (isFrontendOnly()) refuseDataAccess('The database');
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is not set');
    // Sized for one long-running server (Render) behind Supabase's session pooler, where every app
    // and Supabase itself share the plan's connection limit (60 on the Free plan).
    cache.__pmPool = new pg.Pool({
      connectionString,
      max: Number(process.env.DB_POOL_MAX) || 5,
      idleTimeoutMillis: 30_000, // hand idle connections back to the pooler
      connectionTimeoutMillis: 10_000, // fail fast when the database cannot be reached
    });
    // A connection that drops while idle must not crash the server; the pool replaces it
    cache.__pmPool.on('error', () => {});
  }
  return cache.__pmPool;
}

/** The shared client. Created on first use, and kept across hot reloads in development. */
export function db(): PrismaClient {
  if (!cache.__pmPrisma) {
    const adapter = new PrismaPg(pool(), schemaName() ? { schema: schemaName() } : undefined);
    cache.__pmPrisma = new PrismaClient({ adapter });
  }
  return cache.__pmPrisma;
}

/** The app's schema when it is not `public` (DB_SCHEMA), else undefined. */
export function schemaName(): string | undefined {
  const schema = process.env.DB_SCHEMA;
  if (!schema || schema === 'public') return undefined;
  if (!ROLE_NAME.test(schema)) throw new Error('DB_SCHEMA is not a valid schema name');
  return schema;
}

/** Each request's statement timeout (DB_STATEMENT_TIMEOUT_MS) as a setting, or none when it is not set. */
function limits(): Array<[string, string]> {
  const ms = Number(process.env.DB_STATEMENT_TIMEOUT_MS);
  return Number.isInteger(ms) && ms > 0 ? [['statement_timeout', String(ms)]] : [];
}

/**
 * Applies a transaction's settings (role, statement timeout, request claims) in ONE statement:
 * select set_config(name, value, true), ...   The third argument makes each one transaction-local, exactly
 * like `set local`, so nothing carries over to the next request on a pooled connection. Each statement is a
 * network round trip to the database (~60 ms from Render to the shared database), so this saves two per
 * transaction. Names and values are sent as query parameters.
 */
async function applySettings(tx: Tx, settings: Array<[string, string]>): Promise<void> {
  if (settings.length === 0) return;
  const calls = settings.map((_, i) => `set_config($${2 * i + 1}, $${2 * i + 2}, true)`).join(', ');
  await tx.$queryRawUnsafe(`select ${calls}`, ...settings.flat());
}

/** Role server jobs run as (DB_SYSTEM_ROLE), or undefined to run as the connection's login. */
export function systemRole(): string | undefined {
  const role = process.env.DB_SYSTEM_ROLE;
  if (!role) return undefined;
  if (!ROLE_NAME.test(role)) throw new Error('DB_SYSTEM_ROLE is not a valid role name');
  return role;
}

/** Role each user request runs as: `authenticated` on Supabase, an app-specific role elsewhere. */
export function userRole(): string {
  const role = process.env.DB_USER_ROLE || 'authenticated';
  if (!ROLE_NAME.test(role)) throw new Error('DB_USER_ROLE is not a valid role name');
  return role;
}

/** A signed-in user's transaction settings: the role, the statement timeout and the JWT claims. */
function userSettings(userId: string, organizationId?: string): Array<[string, string]> {
  if (!UUID.test(userId)) throw new Error('withUser needs the user id (a uuid)');
  if (organizationId !== undefined && !UUID.test(organizationId)) throw new Error('organizationId must be a uuid');
  return [
    ['role', userRole()],
    ...limits(),
    ['request.jwt.claims', JSON.stringify({ sub: userId, role: 'authenticated' })],
    ['request.jwt.claim.sub', userId],
    ['request.jwt.claim.role', 'authenticated'],
    ['app.organization_id', organizationId ?? ''],
  ];
}

function anonSettings(): Array<[string, string]> {
  return [
    ['role', anonRole()],
    ...limits(),
    ['request.jwt.claims', JSON.stringify({ role: 'anon' })],
    ['request.jwt.claim.role', 'anon'],
  ];
}

function systemSettings(): Array<[string, string]> {
  const role = systemRole();
  return [...(role ? [['role', role] as [string, string]] : []), ...limits()];
}

/** Run fn as the signed-in user, with row-level security applied. */
export async function withUser<T>(userId: string, fn: (tx: Tx) => Promise<T>, options: Options = {}): Promise<T> {
  const settings = userSettings(userId, options.organizationId);
  return db().$transaction(
    async (tx) => {
      // Same settings as `set local role` + `set local statement_timeout` + the claims, in one round trip
      await applySettings(tx, settings);
      return fn(tx);
    },
    { timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS },
  );
}

/** Who a fast transaction runs as (the same three identities as withUser, withAnon and withSystem). */
export type Identity = { kind: 'user'; userId: string } | { kind: 'anon' } | { kind: 'system' };

/** The two raw-query methods the query layer uses, over a plain connection. */
export type RawTx = Pick<Tx, '$queryRawUnsafe' | '$executeRawUnsafe'>;

/**
 * The query layer's transaction, with fewer waits on the database than a Prisma transaction (each wait is a
 * network round trip, ~60 ms from Render to the shared database):
 *   - BEGIN and the settings go together in one message (the settings are fixed role names, a number and
 *     the user's checked uuid, quoted by node-postgres), so they cost one wait instead of two;
 *   - a read (readOnly) gets its rows without waiting for COMMIT, which still runs before the connection is
 *     handed back. A write waits for COMMIT as before.
 * A read therefore waits twice instead of four times. The same settings are transaction-local as before, and
 * row-level security applies exactly as in withUser / withAnon. DB_FAST_TX=0 switches back to Prisma
 * transactions.
 */
export async function inTransaction<T>(who: Identity, fn: (tx: RawTx) => Promise<T>, readOnly: boolean): Promise<T> {
  const settings = who.kind === 'user' ? userSettings(who.userId) : who.kind === 'anon' ? anonSettings() : systemSettings();
  if (process.env.DB_FAST_TX === '0') {
    if (who.kind === 'user') return withUser(who.userId, fn);
    return who.kind === 'anon' ? withAnon(fn) : withSystem(fn);
  }
  db(); // the pool and Prisma share their setup
  await takeTurn(isPageLoad());
  let client: pg.PoolClient;
  try {
    client = await pool().connect();
  } catch (error) {
    endTurn();
    throw error;
  }
  const done = (error?: Error) => { client.release(error); endTurn(); };
  let result: T;
  try {
    const calls = settings.map(([name, value]) => `set_config(${client.escapeLiteral(name)}, ${client.escapeLiteral(value)}, true)`);
    await client.query(calls.length ? `begin; select ${calls.join(', ')}` : 'begin');
    result = await fn(rawTx(client));
  } catch (error) {
    try {
      await client.query('rollback');
      done();
    } catch (rollbackError) {
      done(rollbackError as Error); // a broken connection is closed, not reused
    }
    throw error;
  }
  const commit = client.query('commit').then(
    () => done(),
    (error: Error) => { done(error); throw error; },
  );
  if (readOnly) {
    commit.catch(() => {}); // a read has nothing to keep; the connection is still cleaned up above
    return result;
  }
  await commit;
  return result;
}

/**
 * Turns for the query layer's transactions, one per pool connection. When all are busy, a page load
 * (lib/db/priority.ts) waits in front of background requests, so a tab switch is not stuck behind the
 * widgets of the page just left. A finished turn is handed straight to the next in line.
 */
const turns = globalThis as unknown as { __pmTurns?: { busy: number; first: Array<() => void>; rest: Array<() => void> } };
function turnState() {
  return (turns.__pmTurns ??= { busy: 0, first: [], rest: [] });
}
function takeTurn(pageLoad: boolean): Promise<void> {
  const state = turnState();
  if (state.busy < (Number(process.env.DB_POOL_MAX) || 5)) {
    state.busy += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => (pageLoad ? state.first : state.rest).push(resolve));
}
function endTurn() {
  const state = turnState();
  const next = state.first.shift() || state.rest.shift();
  if (next) next();
  else state.busy -= 1;
}

function rawTx(client: pg.PoolClient): RawTx {
  return {
    $queryRawUnsafe: (async (sql: string, ...params: unknown[]) => (await client.query(sql, params)).rows) as RawTx['$queryRawUnsafe'],
    $executeRawUnsafe: (async (sql: string, ...params: unknown[]) => (await client.query(sql, params)).rowCount ?? 0) as RawTx['$executeRawUnsafe'],
  };
}

/** Role signed-out requests run as (`anon` on Supabase), so row-level security applies to them too. */
export function anonRole(): string {
  const role = process.env.DB_ANON_ROLE || 'anon';
  if (!ROLE_NAME.test(role)) throw new Error('DB_ANON_ROLE is not a valid role name');
  return role;
}

/** Run fn with no signed-in user, as the anonymous role (row-level security applies). */
export async function withAnon<T>(fn: (tx: Tx) => Promise<T>, options: Pick<Options, 'timeoutMs'> = {}): Promise<T> {
  const settings = anonSettings();
  return db().$transaction(
    async (tx) => {
      await applySettings(tx, settings);
      return fn(tx);
    },
    { timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS },
  );
}

/** Run fn as the server itself (no user). Only after the API has checked the caller's access. */
export async function withSystem<T>(fn: (tx: Tx) => Promise<T>, options: Pick<Options, 'timeoutMs'> = {}): Promise<T> {
  const settings = systemSettings();
  return db().$transaction(
    async (tx) => {
      await applySettings(tx, settings);
      return fn(tx);
    },
    { timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS },
  );
}
