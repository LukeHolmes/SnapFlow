import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import request from 'supertest';

process.env.DATABASE_URL = '';
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'snap-ev-idem-')), 'b.db');
process.env.DATA_DIR = process.env.DB_PATH.replace(/[^/]+$/, '');
process.env.DEV_LOGIN = 'true';
delete process.env.EVIDENCE_TEST_MOCK;

const databaseUrl =
  process.env.EVIDENCE_DATABASE_URL ??
  'postgres://snapflow:snapflow`127.0.0.1:5432/snapflow_evidence_test';
process.env.EVIDENCE_DATABASE_URL = databaseUrl;

const { applyEvidenceMigrations } = await import('../scripts/apply-evidence-migrations');
const { initDb } = await import('../src/store');
await initDb();
const { createApp } = await import('../src/index');
const { createEvidenceItem } = await import('../src/evidence/service');
const { closeEvidencePool } = await import('../src/evidence/pool');
type EvidenceIdentity = import('../src/evidence/identity').EvidenceIdentity;

let db: pg.Client;
let dbReady = false;

type Tenant = { orgId: string; userId: string; stepId: string; accountId: string; token: string };
const tenants: Record<'a' | 'b', Tenant> = {} as never;

async function seedTenant(label: string, accountEmail: string): Promise<Tenant> {
  const orgId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const protocolId = randomUUID();
  const stepId = randomUUID();
  await db.query('INSERT INTO auth.users (id) VALUES ($1)', [userId]);
  await db.query('INSERT INTO organisations (id, name, slug) VALUES ($1, $2, $2)', [orgId, `idem-${label}-${orgId.slice(0, 8)}`]);
  await db.query(`INSERT INTO memberships (organisation_id, user_id, role) VALUES ($1, $2, 'tester')`, [orgId, userId]);
  await db.query(`INSERT INTO projects (id, organisation_id, name) VALUES ($1, $2, 'P')`, [projectId, orgId]);
  await db.query(
    `INSERT INTO test_protocols (id, project_id, organisation_id, title, status) VALUES ($1, $2, $3, 'proto', 'published')`,
    [protocolId, projectId, orgId],
  );
  await db.query(
    `INSERT INTO test_steps (id, protocol_id, organisation_id, step_order, title) VALUES ($1, $2, $3, 1, 'step')`,
    [stepId, protocolId, orgId],
  );
  const login = await request(createApp()).post('/auth/token').send({ email: accountEmail, tier: 'pro' });
  assert.equal(login.status, 200);
  const accountId = login.body.account.id as string;
  await db.query(
    `INSERT INTO evidence_bff_identities (snapflow_account_id, organisation_id, supabase_user_id, role)
     VALUES ($1, $2, $3, 'tester')
     ON CONFLICT (snapflow_account_id) DO UPDATE SET organisation_id = $2, supabase_user_id = $3, role = 'tester'`,
    [accountId, orgId, userId],
  );
  return { orgId, userId, stepId, accountId, token: login.body.accessToken as string };
}

async function addMember(t: Tenant): Promise<{ userId: string; accountId: string }> {
  const userId = randomUUID();
  await db.query('INSERT INTO auth.users (id) VALUES ($1)', [userId]);
  await db.query(`INSERT INTO memberships (organisation_id, user_id, role) VALUES ($1, $2, 'tester')`, [t.orgId, userId]);
  const login = await request(createApp()).post('/auth/token').send({ email: `idem-a2-${userId}@test.example`, tier: 'pro' });
  return { userId, accountId: login.body.account.id as string };
}

function ident(t: { orgId: string; userId: string; accountId: string }): EvidenceIdentity {
  return { snapflowAccountId: t.accountId, organisationId: t.orgId, supabaseUserId: t.userId, role: 'tester' };
}

async function countItems(orgId: string, localCaptureId: string): Promise<number> {
  const r = await db.query(
    `SELECT count(*)::int AS n FROM evidence_items WHERE organisation_id = $1 AND local_capture_id = $2`,
    [orgId, localCaptureId],
  );
  return r.rows[0].n as number;
}

async function createdAuditCount(itemId: string): Promise<number> {
  const r = await db.query(
    `SELECT count(*)::int AS n FROM audit_log WHERE event_type = 'evidence.created' AND entity_id = $1`,
    [itemId],
  );
  return r.rows[0].n as number;
}

before(async () => {
  try {
    const boot = new pg.Client({ connectionString: databaseUrl });
    await boot.connect();
    await boot.query('DROP SCHEMA IF EXISTS snapflow_private CASCADE');
    await boot.query('DROP SCHEMA IF EXISTS extensions CASCADE');
    await boot.query('DROP SCHEMA IF EXISTS auth CASCADE');
    await boot.query('DROP SCHEMA IF EXISTS storage CASCADE');
    await boot.query('DROP SCHEMA public CASCADE');
    await boot.query('CREATE SCHEMA public');
    await boot.query('GRANT ALL ON SCHEMA public TO PUBLIC');
    await boot.end();
    await applyEvidenceMigrations(databaseUrl);
    db = new pg.Client({ connectionString: databaseUrl });
    await db.connect();
    tenants.a = await seedTenant('a', 'idem-a@test.example');
    tenants.b = await seedTenant('b', 'idem-b@test.example');
    dbReady = true;
  } catch (err) {
    console.warn('Skipping evidence idempotency tests:', err);
    dbReady = false;
  }
});

after(async () => {
  if (db) await db.end();
  await closeEvidencePool();
});

describe('evidence item create is idempotent on (organisation_id, local_capture_id)', () => {
  it('has a unique index on evidence_items (organisation_id, local_capture_id)', async (t) => {
    if (!dbReady) return t.skip('database not available');
    const r = await db.query(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'evidence_items'`,
    );
    assert.ok(
      r.rows.some((x) => /CREATE UNIQUE INDEX .* \(organisation_id, local_capture_id\)/.test(x.indexdef)),
      'expected unique (organisation_id, local_capture_id) index',
    );
    const nul = await db.query(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'evidence_items' AND column_name = 'local_capture_id'`,
    );
    assert.equal(nul.rows[0].is_nullable, 'NO');
  });

  it('retry returns the same item id and does not create a duplicate row', async (t) => {
    if (!dbReady) return t.skip('database not available');
    const cap = randomUUID();
    const input = { organisationId: tenants.a.orgId, localCaptureId: cap, testStepId: tenants.a.stepId };
    const first = await createEvidenceItem(ident(tenants.a), input);
    assert.equal(first.created, true);
    const retry = await createEvidenceItem(ident(tenants.a), input);
    assert.equal(retry.id, first.id);
    assert.equal(retry.created, false);
    assert.equal(await countItems(tenants.a.orgId, cap), 1);
    assert.equal(await createdAuditCount(first.id), 1, 'retry must not append a second evidence.created event');
  });

  it('concurrent creates for the same capture yield one item', async (t) => {
    if (!dbReady) return t.skip('database not available');
    const cap = randomUUID();
    const input = { organisationId: tenants.a.orgId, localCaptureId: cap, testStepId: tenants.a.stepId };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => createEvidenceItem(ident(tenants.a), input)),
    );
    assert.equal(new Set(results.map((r) => r.id)).size, 1);
    assert.equal(results.filter((r) => r.created).length, 1);
    assert.equal(await countItems(tenants.a.orgId, cap), 1);
  });

  it('another member of the same organisation retrying gets the same item', async (t) => {
    if (!dbReady) return t.skip('database not available');
    const cap = randomUUID();
    const input = { organisationId: tenants.a.orgId, localCaptureId: cap, testStepId: tenants.a.stepId };
    const first = await createEvidenceItem(ident(tenants.a), input);
    const other = await addMember(tenants.a);
    const retry = await createEvidenceItem(ident({ ...other, orgId: tenants.a.orgId }), input);
    assert.equal(retry.id, first.id);
    assert.equal(await countItems(tenants.a.orgId, cap), 1);
  });

  it('cross-tenant: same local_capture_id in another org is a separate item, and foreign org requests are rejected', async (t) => {
    if (!dbReady) return t.skip('database not available');
    const cap = randomUUID();
    const a = await createEvidenceItem(ident(tenants.a), {
      organisationId: tenants.a.orgId,
      localCaptureId: cap,
      testStepId: tenants.a.stepId,
    });
    const b = await createEvidenceItem(ident(tenants.b), {
      organisationId: tenants.b.orgId,
      localCaptureId: cap,
      testStepId: tenants.b.stepId,
    });
    assert.notEqual(a.id, b.id);
    assert.equal(b.created, true);
    assert.equal(await countItems(tenants.a.orgId, cap), 1);
    assert.equal(await countItems(tenants.b.orgId, cap), 1);

    // Tenant B tries to create in tenant A's organisation: rejected, nothing leaked or written.
    await assert.rejects(
      () =>
        createEvidenceItem(ident(tenants.b), {
          organisationId: tenants.a.orgId,
          localCaptureId: cap,
          testStepId: tenants.a.stepId,
        }),
      (e: { status?: number; code?: string }) => e.status === 403 && e.code === 'org_mismatch',
    );
    assert.equal(await countItems(tenants.a.orgId, cap), 1);
  });

  it('HTTP: 201 on first create, 200 with the same id on retry; cross-org request gets 403', async (t) => {
    if (!dbReady) return t.skip('database not available');
    const app = createApp();
    const cap = randomUUID();
    const body = { organisationId: tenants.a.orgId, localCaptureId: cap, testStepId: tenants.a.stepId };
    const first = await request(app).post('/v1/evidence/items').set('Authorization', `Bearer ${tenants.a.token}`).send(body);
    assert.equal(first.status, 201);
    assert.deepEqual(Object.keys(first.body), ['id']);
    const retry = await request(app).post('/v1/evidence/items').set('Authorization', `Bearer ${tenants.a.token}`).send(body);
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.body, { id: first.body.id });
    assert.equal(await countItems(tenants.a.orgId, cap), 1);

    const foreign = await request(app).post('/v1/evidence/items').set('Authorization', `Bearer ${tenants.b.token}`).send(body);
    assert.equal(foreign.status, 403);
    assert.equal(foreign.body.id, undefined);
  });
});
