const pool = require('../config/database');
const InstallationRequest = require('../models/InstallationRequest');
const { transforms } = require('../utils/normalizers');

/**
 * An installer completing an installation from a meter in their hands, with
 * no job assigned to them first (2026-11-21). The disco is the meter's own.
 *
 * The account number decides what happens:
 *   NEW          not in the disco's list: the installer enters the customer,
 *                and a job is created and completed.
 *   AVAILABLE    in the list, pending and unassigned: it's assigned to the
 *                installer and completed, so the disco's records stay in step.
 *   YOURS        already assigned to this installer and open: completed.
 *   UNAVAILABLE  anything else; nothing is changed.
 * The completion itself is InstallationRequest.recordInstallationTx, the same
 * rules and records as reporting an assigned job.
 */

const OPEN_STATUSES = ['ASSIGNED', 'IN_PROGRESS'];
const NEW_CUSTOMER_REQUIRED = { customerName: 'customer name', customerPhone: 'customer phone', customerAddress: 'customer address' };
const CUSTOMER_FIELDS = [
  'customerName', 'customerPhone', 'customerEmail', 'customerAddress', 'region', 'area',
  'feederName', 'transformerName', 'transformerCode', 'installationPosition'
];

/** The account's state for this installer, from its job row (or null). Pure. */
const lookupState = (job, installerId) => {
  if (!job) return { state: 'NEW' };
  const assignee = job.assigned_to ? String(job.assigned_to) : null;
  const mine = assignee === String(installerId);

  if (job.status === 'PENDING' && !assignee) return { state: 'AVAILABLE' };
  if (mine && OPEN_STATUSES.includes(job.status)) return { state: 'YOURS' };

  let reason;
  if (job.status === 'INSTALLED' || job.status === 'EXPORTED') reason = 'This account has already been installed.';
  else if (job.status === 'CANCELLED') reason = 'This account was cancelled. Ask an admin.';
  else if (mine && job.status === 'FAILED') reason = 'This job is marked failed. Ask an admin to reassign it to you.';
  else if (assignee && !mine) reason = 'This account is assigned to another installer.';
  else reason = `This account can't be installed now (${job.status}).`;
  return { state: 'UNAVAILABLE', reason };
};

/** Required new-customer fields the body leaves blank. Pure. */
const missingCustomerFields = (body = {}) =>
  Object.keys(NEW_CUSTOMER_REQUIRED).filter((key) => !String(body[key] ?? '').trim());

/** The customer details shown on the form; nothing else of the job. */
const customerView = (row) => ({
  accountNumber: row.account_number,
  customerName: row.customer_name,
  customerPhone: row.customer_phone,
  customerAddress: row.customer_address,
  region: row.region,
  area: row.area,
  feederName: row.feeder_name,
  transformerName: row.transformer_name,
  transformerCode: row.transformer_code,
  installationPosition: row.installation_position,
  meterType: row.meter_type
});

/** The token of one of our own /files/{token} links, else null. */
const fileTokenOf = (url) => {
  const match = String(url || '').match(/\/files\/([0-9a-f-]{36})(?:[/?#]|$)/i);
  return match ? match[1] : null;
};

/**
 * The meter, if this installer holds it and is profiled for its disco.
 * Returns { meter } or { error }.
 */
const heldMeter = async (db, user, meterNumber, { lock = false } = {}) => {
  const result = await db.query(
    `SELECT m.*, d.code AS disco_code FROM meters m JOIN discos d ON d.id = m.disco_id
     WHERE m.meter_number = $1${lock ? ' FOR UPDATE OF m' : ''}`,
    [meterNumber]
  );
  const meter = result.rows[0];
  if (!meter) return { error: 'METER_NOT_FOUND' };
  if (meter.assignment_status !== 'ASSIGNED' || String(meter.assigned_to) !== String(user.id)) {
    return { error: 'METER_NOT_YOURS' };
  }
  if (!(user.discoIds || []).includes(meter.disco_id)) return { error: 'DISCO_NOT_PROFILED', discoCode: meter.disco_code };
  return { meter };
};

class FieldInstallationService {
  static async lookup(user, { meterNumber, accountNumber }) {
    const { meter, error, discoCode } = await heldMeter(pool, user, meterNumber);
    if (error) return { error, discoCode };

    const result = await pool.query(
      'SELECT * FROM installation_request WHERE disco_id = $1 AND account_number = $2',
      [meter.disco_id, accountNumber]
    );
    const row = result.rows[0] || null;
    const state = lookupState(row, user.id);

    return {
      ...state,
      discoCode: meter.disco_code,
      meterType: meter.phase_type,
      ...((state.state === 'AVAILABLE' || state.state === 'YOURS') ? { job: customerView(row) } : {})
    };
  }

  /**
   * Find or create the job, assign it if it's free, and complete it, in one
   * transaction. Returns { request, meterNumber, created } or { error, ... }.
   */
  static async install(user, body) {
    const client = await pool.connect();
    const fail = async (result) => { await client.query('ROLLBACK'); return result; };

    try {
      await client.query('BEGIN');

      const held = await heldMeter(client, user, body.meterNumber, { lock: true });
      if (held.error) return fail({ error: held.error, discoCode: held.discoCode });
      const { meter } = held;

      const select = () => client.query(
        'SELECT * FROM installation_request WHERE disco_id = $1 AND account_number = $2 FOR UPDATE',
        [meter.disco_id, body.accountNumber]
      );

      let row = (await select()).rows[0] || null;
      let created = false;

      if (!row) {
        const missing = missingCustomerFields(body);
        if (missing.length) return fail({ error: 'MISSING_CUSTOMER_FIELDS', missing: missing.map((k) => NEW_CUSTOMER_REQUIRED[k]) });

        // ON CONFLICT: another installer may create the same account at the
        // same moment. The loser waits for the winner's commit, then reads the
        // winner's row below and gets UNAVAILABLE.
        const values = CUSTOMER_FIELDS.map((key) => {
          const v = String(body[key] ?? '').trim();
          if (!v) return null;
          return key === 'customerPhone' ? transforms.ngPhone(v) : v;
        });
        const insert = await client.query(
          `INSERT INTO installation_request
             (disco_id, account_number, customer_name, customer_phone, customer_email, customer_address,
              region, area, feeder_name, transformer_name, transformer_code, installation_position,
              meter_type, status, source, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'PENDING', 'MANUAL', $14)
           ON CONFLICT (disco_id, account_number) DO NOTHING
           RETURNING id`,
          [meter.disco_id, body.accountNumber, ...values, meter.phase_type, user.id]
        );
        created = insert.rows.length > 0;
        row = (await select()).rows[0];
      }

      // A job created just now is pending and unassigned, so it reads AVAILABLE.
      const { state, reason } = lookupState(row, user.id);
      if (state === 'UNAVAILABLE') return fail({ error: 'ACCOUNT_UNAVAILABLE', reason });

      if (state === 'AVAILABLE') {
        await client.query(
          `UPDATE installation_request
           SET status = 'ASSIGNED', assigned_to = $1, assigned_by = $1,
               assigned_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [user.id, row.id]
        );
      }

      const result = await InstallationRequest.recordInstallationTx(client, {
        requestId: row.id,
        completedById: user.id,
        byAssignee: true,
        meterNumber: body.meterNumber,
        sealNumber: body.sealNumber,
        installationDate: body.installationDate,
        latitude: body.latitude,
        longitude: body.longitude,
        installationPhotoUrl: body.installationPhotoUrl,
        discoSupervisor: body.discoSupervisor,
        notes: body.notes
      });
      if (result.error) return fail(result);

      // A photo uploaded before the job existed carries no entity; tie it to
      // the job now, so it's found under the installation like any other.
      const token = fileTokenOf(body.installationPhotoUrl);
      if (token) {
        await client.query(
          `UPDATE file_attachments SET entity_type = 'installation', entity_id = $1
           WHERE public_token = $2 AND uploaded_by = $3 AND (entity_id IS NULL OR entity_id = '')`,
          [String(row.id), token, user.id]
        );
      }

      await client.query('COMMIT');
      return { request: await InstallationRequest.findById(row.id), meterNumber: result.meterNumber, created };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}

module.exports = FieldInstallationService;
module.exports.lookupState = lookupState;
module.exports.missingCustomerFields = missingCustomerFields;
module.exports.fileTokenOf = fileTokenOf;
