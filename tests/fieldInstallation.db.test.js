/**
 * Installing from a meter in hand, end to end over HTTP against a real
 * Postgres. Writes data, so it runs only against a throwaway local database:
 *
 *   RUN_DB_TESTS=1 DB_HOST=127.0.0.1 DB_PORT=55432 DB_NAME=t DB_USER=postgres \
 *   DB_PASSWORD=test DB_SSL=false NODE_ENV=test npx jest tests/fieldInstallation.db.test.js
 *
 * (after `node src/database/migrate.js` with the same variables). Skipped
 * otherwise, and refuses any non-local host.
 */
const LOCAL_HOSTS = ['127.0.0.1', 'localhost'];
const enabled = process.env.RUN_DB_TESTS === '1' && LOCAL_HOSTS.includes(process.env.DB_HOST);
const run = enabled ? describe : describe.skip;

run('installing from a meter in hand (database)', () => {
  /* eslint-disable global-require */
  const jwt = require('jsonwebtoken');
  let pool;
  let server;
  let base;
  const fx = {};
  // Unique per run, so the suite can be repeated on the same database.
  const RUN = Date.now().toString(36).toUpperCase();
  let serial = Date.now() % 100000000;

  const q = async (sql, params) => (await pool.query(sql, params)).rows;
  const token = (user) => jwt.sign({ userId: user.id, role: user.role, phone: user.phone }, process.env.JWT_SECRET, { expiresIn: '10m' });
  const call = async (user, method, path, body) => {
    const response = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${token(user)}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, body: await response.json() };
  };

  const makeUser = async (role, discoIds) => {
    serial += 1;
    const [user] = await q(
      `INSERT INTO users (first_name, last_name, role, nin, phone, email, password_hash)
       VALUES ($1, 'Tester', $2, $3, $4, $5, 'x') RETURNING id, role, phone`,
      [`${role}${serial}`, role, String(10000000000 + serial), `07${String(serial).padStart(9, '0')}`, `u${serial}@t.co`]
    );
    for (const d of discoIds) await q('INSERT INTO user_discos (user_id, disco_id) VALUES ($1, $2)', [user.id, d]);
    return user;
  };

  // A meter in the installer's hands, with its dispatch audit row.
  const giveMeter = async (installer, discoId, phase = 'SINGLE PHASE') => {
    serial += 1;
    const number = `09${String(serial).padStart(11, '0')}`;
    const [batch] = await q(
      `INSERT INTO assignment_batches (batch_ref, assignment_type, disco_id, installer_id, status, item_count)
       VALUES ($1, 'METER', $2, $3, 'ACTIVE', 1) RETURNING id`,
      [`MB-T-${RUN}-${serial}`, discoId, installer.id]
    );
    const [meter] = await q(
      `INSERT INTO meters (meter_number, phase_type, status, disco_id, assignment_status, assigned_to, assigned_at, assignment_batch_id)
       VALUES ($1, $2, 'AVAILABLE', $3, 'ASSIGNED', $4, now(), $5) RETURNING id, meter_number`,
      [number, phase, discoId, installer.id, batch.id]
    );
    await q(
      `INSERT INTO meter_assignments (assignment_batch_id, meter_id, meter_number, installer_id, status)
       VALUES ($1, $2, $3, $4, 'ASSIGNED')`,
      [batch.id, meter.id, number, installer.id]
    );
    return number;
  };

  const report = (extra = {}) => {
    serial += 1;
    return {
      sealNumber: `SL-${serial}`,
      installationDate: '2026-11-21',
      latitude: 4.92,
      longitude: 6.26,
      installationPhotoUrl: 'https://example.com/p.jpg',
      discoSupervisor: 'Sup Visor',
      ...extra
    };
  };

  const jobFor = async (discoId, account) =>
    (await q('SELECT * FROM installation_request WHERE disco_id = $1 AND account_number = $2', [discoId, account]))[0];

  beforeAll(async () => {
    // Its own signing key: .env (the live database's settings) is never loaded here.
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'field-installation-test-secret';
    pool = require('../src/config/database');
    if (!LOCAL_HOSTS.includes(pool.options.host)) throw new Error(`Refusing to write to ${pool.options.host}`);
    const app = require('../src/app');
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api/v1/installations`;

    fx.disco = (await q("SELECT id FROM discos WHERE code = 'PHEDC'"))[0].id;
    fx.otherDisco = (await q("SELECT id FROM discos WHERE code = 'ABA_POWER'"))[0].id;
    await q(
      `INSERT INTO meter_types (disco_id, name, amount) VALUES ($1, 'Single Phase', 107500)
       ON CONFLICT DO NOTHING`,
      [fx.disco]
    );
    fx.me = await makeUser('INSTALLER', [fx.disco]);
    fx.other = await makeUser('INSTALLER', [fx.disco]);
  });

  afterAll(async () => {
    if (server) server.close();
    if (pool) await pool.end();
  });

  it('looks up a new account, then creates and completes it with the customer entered', async () => {
    const meter = await giveMeter(fx.me, fx.disco);
    const lookup = await call(fx.me, 'GET', `/me/account-lookup?meterNumber=${meter}&accountNumber=${RUN}-NEW-001`);
    expect(lookup.body.data).toMatchObject({ state: 'NEW', discoCode: 'PHEDC' });

    const [upload] = await q(
      `INSERT INTO file_attachments (storage_key, content_type, size_bytes, uploaded_by)
       VALUES ('k/' || gen_random_uuid(), 'image/jpeg', 10, $1) RETURNING public_token`,
      [fx.me.id]
    );
    const photo = `https://api.memetering.com/api/v1/files/${upload.public_token}`;

    const res = await call(fx.me, 'POST', '/me/install', {
      accountNumber: `${RUN}-NEW-001`, customerName: 'Ada Obi', customerPhone: '8031234567', customerAddress: '1 Market Rd',
      region: 'Bayelsa', meterNumber: meter, ...report({ installationPhotoUrl: photo })
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ status: 'INSTALLED', customerName: 'Ada Obi', customerPhone: '08031234567', meterNumber: meter });

    const job = await jobFor(fx.disco, `${RUN}-NEW-001`);
    expect(job).toMatchObject({ source: 'MANUAL', status: 'INSTALLED', meter_type: 'SINGLE PHASE', region: 'Bayelsa', payment_status: 'EARNED' });
    expect(job.assigned_to).toBe(fx.me.id);
    expect(job.installed_by).toBe(fx.me.id);
    expect(job.completed_by).toBe(fx.me.id);
    expect(job.created_by).toBe(fx.me.id);
    expect(Number(job.payment_amount)).toBe(107500);

    const [m] = await q('SELECT assignment_status, status, installation_request_id FROM meters WHERE meter_number = $1', [meter]);
    expect(m).toMatchObject({ assignment_status: 'USED', status: 'INSTALLED', installation_request_id: job.id });
    const [audit] = await q('SELECT status, installation_request_id FROM meter_assignments WHERE meter_number = $1', [meter]);
    expect(audit).toMatchObject({ status: 'USED', installation_request_id: job.id });
    const [file] = await q('SELECT entity_type, entity_id FROM file_attachments WHERE public_token = $1', [upload.public_token]);
    expect(file).toEqual({ entity_type: 'installation', entity_id: String(job.id) });
  });

  it("completes a pending account from the disco's list, keeping its customer details", async () => {
    await q(
      `INSERT INTO installation_request (disco_id, account_number, customer_name, customer_address, status, source)
       VALUES ($1, $2, 'From The List', '9 Sheet Rd', 'PENDING', 'IMPORT')`,
      [fx.disco, `${RUN}-LIST-001`]
    );
    const meter = await giveMeter(fx.me, fx.disco);
    const lookup = await call(fx.me, 'GET', `/me/account-lookup?meterNumber=${meter}&accountNumber=${RUN}-LIST-001`);
    expect(lookup.body.data).toMatchObject({ state: 'AVAILABLE', job: { customerName: 'From The List', customerAddress: '9 Sheet Rd' } });

    // Customer fields sent anyway are ignored for an existing account.
    const res = await call(fx.me, 'POST', '/me/install', { accountNumber: `${RUN}-LIST-001`, customerName: 'Changed', meterNumber: meter, ...report() });
    expect(res.status).toBe(201);
    const job = await jobFor(fx.disco, `${RUN}-LIST-001`);
    expect(job).toMatchObject({ status: 'INSTALLED', source: 'IMPORT', customer_name: 'From The List' });
    expect(job.assigned_to).toBe(fx.me.id);
  });

  it('completes a job already assigned to you', async () => {
    await q(
      `INSERT INTO installation_request (disco_id, account_number, customer_name, status, source, assigned_to, assigned_at)
       VALUES ($1, $3, 'Mine', 'ASSIGNED', 'IMPORT', $2, now())`,
      [fx.disco, fx.me.id, `${RUN}-MINE-001`]
    );
    const meter = await giveMeter(fx.me, fx.disco);
    expect((await call(fx.me, 'GET', `/me/account-lookup?meterNumber=${meter}&accountNumber=${RUN}-MINE-001`)).body.data.state).toBe('YOURS');
    expect((await call(fx.me, 'POST', '/me/install', { accountNumber: `${RUN}-MINE-001`, meterNumber: meter, ...report() })).status).toBe(201);
  });

  it("refuses another installer's job, revealing nothing and changing nothing", async () => {
    await q(
      `INSERT INTO installation_request (disco_id, account_number, customer_name, customer_phone, status, source, assigned_to, assigned_at)
       VALUES ($1, $3, 'Secret Name', '08099999999', 'ASSIGNED', 'IMPORT', $2, now())`,
      [fx.disco, fx.other.id, `${RUN}-THEIRS-001`]
    );
    const meter = await giveMeter(fx.me, fx.disco);
    const lookup = await call(fx.me, 'GET', `/me/account-lookup?meterNumber=${meter}&accountNumber=${RUN}-THEIRS-001`);
    expect(lookup.body.data).toEqual({ state: 'UNAVAILABLE', reason: 'This account is assigned to another installer.', discoCode: 'PHEDC', meterType: 'SINGLE PHASE' });

    const res = await call(fx.me, 'POST', '/me/install', { accountNumber: `${RUN}-THEIRS-001`, meterNumber: meter, ...report() });
    expect(res).toMatchObject({ status: 409, body: { message: 'This account is assigned to another installer.' } });
    expect((await jobFor(fx.disco, `${RUN}-THEIRS-001`)).assigned_to).toBe(fx.other.id);
    expect((await q('SELECT assignment_status FROM meters WHERE meter_number = $1', [meter]))[0].assignment_status).toBe('ASSIGNED');
  });

  it('asks for the customer details a new account needs, and creates nothing', async () => {
    const meter = await giveMeter(fx.me, fx.disco);
    const res = await call(fx.me, 'POST', '/me/install', { accountNumber: `${RUN}-NEW-002`, customerName: 'Bo', meterNumber: meter, ...report() });
    expect(res).toMatchObject({ status: 400, body: { message: 'This account is new. Enter the customer phone, customer address.' } });
    expect(await jobFor(fx.disco, `${RUN}-NEW-002`)).toBeUndefined();
  });

  it('rolls back the new job when the seal is already used', async () => {
    const meter = await giveMeter(fx.me, fx.disco);
    const used = (await q('SELECT seal_number FROM installation_request WHERE account_number = $1', [`${RUN}-NEW-001`]))[0].seal_number;
    const res = await call(fx.me, 'POST', '/me/install', {
      accountNumber: `${RUN}-NEW-003`, customerName: 'Cy', customerPhone: '08030000000', customerAddress: '3 Rd',
      meterNumber: meter, ...report({ sealNumber: `X${used.replace(/\D/g, '')}` })
    });
    expect(res).toMatchObject({ status: 409, body: { message: 'Seal number already exists' } });
    expect(await jobFor(fx.disco, `${RUN}-NEW-003`)).toBeUndefined();
    expect((await q('SELECT assignment_status FROM meters WHERE meter_number = $1', [meter]))[0].assignment_status).toBe('ASSIGNED');
  });

  it("refuses a meter you don't hold", async () => {
    const theirs = await giveMeter(fx.other, fx.disco);
    const res = await call(fx.me, 'GET', `/me/account-lookup?meterNumber=${theirs}&accountNumber=ANY`);
    expect(res).toMatchObject({ status: 400, body: { message: 'That meter is not assigned to you' } });
  });

  it("refuses a meter from a disco you aren't profiled for", async () => {
    const meter = await giveMeter(fx.me, fx.otherDisco);
    const res = await call(fx.me, 'GET', `/me/account-lookup?meterNumber=${meter}&accountNumber=ANY`);
    expect(res).toMatchObject({ status: 403, body: { message: "You aren't profiled for ABA_POWER, this meter's disco" } });
  });

  it('lets only one of two installers create the same new account at once', async () => {
    const mine = await giveMeter(fx.me, fx.disco);
    const theirs = await giveMeter(fx.other, fx.disco);
    const body = (meterNumber) => ({
      accountNumber: `${RUN}-RACE-001`, customerName: 'Race', customerPhone: '08031111111', customerAddress: 'Race Rd', meterNumber, ...report()
    });
    const results = await Promise.all([call(fx.me, 'POST', '/me/install', body(mine)), call(fx.other, 'POST', '/me/install', body(theirs))]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await q('SELECT count(*)::int n FROM installation_request WHERE account_number = $1', [`${RUN}-RACE-001`]))[0].n).toBe(1);
  });

  it('keeps staff out', async () => {
    const admin = await makeUser('ADMIN', [fx.disco]);
    expect((await call(admin, 'POST', '/me/install', { accountNumber: 'X', meterNumber: 'Y', ...report() })).status).toBe(403);
  });
});
