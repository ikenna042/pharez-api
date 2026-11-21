const pool = require('../config/database');
const Disco = require('../models/Disco');
const Meter = require('../models/Meter');
const InstallationRequest = require('../models/InstallationRequest');
const ExportBatch = require('../models/ExportBatch');
const InstallationExportService = require('../services/installationExportService');
const InstallationCustomExportService = require('../services/installationCustomExportService');
const FieldInstallationService = require('../services/fieldInstallationService');
const { asyncHandler } = require('../middleware/errorHandler');
const {
  canAccessDisco, resolveAccessibleDisco, resolveListScope, allowedDiscoIds
} = require('../utils/discoAccess');
const { LIMITS: CUSTOM_EXPORT_LIMITS } = require('../config/installationExportFields');

const notFound = (res) => res.status(404).json({ success: false, message: 'Installation request not found' });

/**
 * One installation, if the caller may see its disco. A request in a disco the
 * caller isn't profiled for answers 404 -- not 403 -- so its existence isn't
 * confirmed. Sends the 404 itself and returns null.
 */
const loadAccessibleRequest = async (req, res) => {
  const request = await InstallationRequest.findById(req.params.id);
  if (!request || !canAccessDisco(req.user, request.discoId)) {
    notFound(res);
    return null;
  }
  return request;
};

/* ----------------------------- admin ----------------------------- */

const createInstallationRequest = asyncHandler(async (req, res) => {
  const { discoCode, accountNumber, ...rest } = req.body;

  const disco = await resolveAccessibleDisco(req, res, discoCode);
  if (!disco) return;

  const existing = await InstallationRequest.findByAccountNumber(disco.id, accountNumber);
  if (existing) {
    return res.status(400).json({
      success: false,
      message: `Account ${accountNumber} already exists for ${disco.code}`
    });
  }

  const created = await InstallationRequest.create({
    discoId: disco.id,
    accountNumber,
    ...rest,
    source: 'MANUAL',
    createdBy: req.user ? req.user.id : null
  });

  res.status(201).json({ success: true, message: 'Installation request created', data: created });
});

const getInstallations = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;

  const scope = await resolveListScope(req, res, q.discoCode);
  if (!scope) return;

  const { requests, pagination } = await InstallationRequest.findAll({
    page: Number(q.page || 1),
    limit: Number(q.limit || 20),
    discoIds: scope.discoIds,
    status: q.status,
    assignedTo: q.installerId,
    assignmentBatchId: q.assignmentBatchId,
    importBatchId: q.importBatchId,
    search: q.search,
    from: q.from,
    to: q.to
  });

  res.json({ success: true, data: requests, pagination });
});

const searchInstallations = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;

  const scope = await resolveListScope(req, res, q.discoCode);
  if (!scope) return;

  const { requests, pagination } = await InstallationRequest.findAll({
    page: Number(q.page || 1),
    limit: Number(q.limit || 20),
    discoIds: scope.discoIds,
    status: q.status,
    search: q.q
  });

  res.json({ success: true, data: requests, pagination });
});

const getInstallationStatistics = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;

  const scope = await resolveListScope(req, res, q.discoCode);
  if (!scope) return;

  const stats = await InstallationRequest.getStatistics({ discoIds: scope.discoIds });
  res.json({ success: true, data: stats });
});

const getInstallationById = asyncHandler(async (req, res) => {
  const request = await loadAccessibleRequest(req, res);
  if (!request) return;

  // An installer may only look at their own work.
  if (req.user.role === 'INSTALLER' && String(request.assignedTo) !== String(req.user.id)) {
    return res.status(403).json({ success: false, message: 'This installation is not assigned to you' });
  }

  res.json({ success: true, data: request });
});

const cancelInstallation = asyncHandler(async (req, res) => {
  if (!(await loadAccessibleRequest(req, res))) return;

  const cancelled = await InstallationRequest.cancel(req.params.id, req.body.reason);

  if (!cancelled) {
    return res.status(400).json({
      success: false,
      message: 'Only PENDING or ASSIGNED installations can be cancelled'
    });
  }

  res.json({ success: true, message: 'Installation cancelled', data: cancelled });
});

const REVERT_FAILURES = {
  REQUEST_NOT_FOUND: () => [404, 'Installation request not found'],
  ALREADY_EXPORTED: () => [409, 'This installation has already been exported to the disco and cannot be reverted'],
  NOT_INSTALLED: (r) => [400, `Only an INSTALLED installation can be reverted (this one is ${r.status})`]
};

const revertInstallation = asyncHandler(async (req, res) => {
  if (!(await loadAccessibleRequest(req, res))) return;

  const result = await InstallationRequest.revertCompletion(req.params.id);

  if (result.error) {
    const [status, message] = REVERT_FAILURES[result.error](result);
    return res.status(status).json({ success: false, message });
  }

  console.warn(
    `[installations] ${req.user.id} reverted installation ${req.params.id} to PENDING `
    + `(meter ${result.meterNumber || 'none'} returned to stock)`
    + (req.body.reason ? `: ${req.body.reason}` : '')
  );

  res.json({
    success: true,
    message: `Installation reverted to PENDING${result.meterNumber ? `; meter ${result.meterNumber} is available again` : ''}`,
    data: result.request
  });
});

const SEAL_UPDATE_FAILURES = {
  REQUEST_NOT_FOUND: () => [404, 'Installation request not found'],
  NOT_INSTALLED: (r) => [400, `Only a completed installation has a seal to correct (this one is ${r.status})`],
  SEAL_EXISTS: () => [409, 'Seal number already exists']
};

const updateInstallationSeal = asyncHandler(async (req, res) => {
  if (!(await loadAccessibleRequest(req, res))) return;

  const result = await InstallationRequest.updateSeal(req.params.id, req.body.sealNumber);

  if (result.error) {
    const [status, message] = SEAL_UPDATE_FAILURES[result.error](result);
    return res.status(status).json({ success: false, message });
  }

  console.warn(
    `[installations] ${req.user.id} changed the seal on installation ${req.params.id} `
    + `from ${result.previousSeal || 'none'} to ${result.request.sealNumber}`
    + (req.body.reason ? `: ${req.body.reason}` : '')
  );

  res.json({ success: true, message: 'Seal number updated', data: result.request });
});

const listSealDuplicates = asyncHandler(async (req, res) => {
  const groups = await InstallationRequest.findSealDuplicates();
  res.json({ success: true, data: groups });
});

/* ------------------------- custom export ------------------------- */

const getCustomExportFields = asyncHandler(async (req, res) => {
  res.json({ success: true, data: InstallationCustomExportService.describe(req.user) });
});

// Choose columns, filters and an optional grouping; get Excel or CSV.
const customExport = asyncHandler(async (req, res) => {
  const { errors, spec } = InstallationCustomExportService.validate(req.body, req.user);
  if (errors) {
    return res.status(400).json({ success: false, message: `Invalid export request: ${errors.join('; ')}`, errors });
  }

  // Every requested disco must be one the caller can access (404/403 sent by
  // resolveAccessibleDisco); none requested means all of theirs.
  let discoIds = allowedDiscoIds(req.user);
  let scopeLabel = discoIds === null ? 'All discos' : 'All discos you can access';
  const codes = [...new Set(req.body.discoCodes || [])];
  if (codes.length > 0) {
    const discos = [];
    for (const code of codes) {
      const disco = await resolveAccessibleDisco(req, res, code);
      if (!disco) return undefined;
      discos.push(disco);
    }
    discoIds = discos.map((d) => d.id);
    scopeLabel = discos.map((d) => d.code).join(', ');
  }

  const rowCount = await InstallationCustomExportService.count(spec, discoIds);
  if (rowCount === 0) {
    return res.status(404).json({ success: false, message: 'No installations match these filters' });
  }
  const limit = CUSTOM_EXPORT_LIMITS[spec.format];
  if (rowCount > limit) {
    return res.status(400).json({
      success: false,
      message: `This export has ${rowCount.toLocaleString()} rows; ${spec.format.toUpperCase()} allows at most `
        + `${limit.toLocaleString()}. Narrow the filters${spec.format === 'xlsx' ? ' or choose CSV' : ''}.`
    });
  }

  console.info(
    `[custom-export] ${req.user.id} (${req.user.role}) ${spec.format} ${rowCount} rows; scope: ${scopeLabel}; `
    + `filters: ${InstallationCustomExportService.describeFilters(spec).join('; ') || 'none'}`
  );

  const fileName = InstallationCustomExportService.fileName(spec);
  if (spec.format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    return InstallationCustomExportService.streamCsv(spec, discoIds, res);
  }

  const buffer = await InstallationCustomExportService.buildWorkbook(spec, discoIds, {
    scopeLabel,
    generatedBy: `${[req.user.firstName, req.user.lastName].filter(Boolean).join(' ')} (${req.user.role})`
  });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  return res.send(buffer);
});

/* --------------------------- installer --------------------------- */

const getMyJobs = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;

  const { requests, pagination } = await InstallationRequest.findAll({
    page: Number(q.page || 1),
    limit: Number(q.limit || 20),
    assignedTo: req.user.id,
    status: q.status,
    search: q.search
  });

  res.json({ success: true, data: requests, pagination });
});

const getMyMeters = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;

  const { meters, pagination } = await Meter.findAssignedToInstaller(req.user.id, {
    page: Number(q.page || 1),
    limit: Number(q.limit || 50),
    phaseType: q.phaseType
  });

  res.json({ success: true, data: meters, pagination });
});

const startInstallation = asyncHandler(async (req, res) => {
  const started = await InstallationRequest.markStarted(req.params.id, req.user.id);

  if (!started) {
    return res.status(400).json({
      success: false,
      message: 'Installation must be ASSIGNED to you before it can be started'
    });
  }

  res.json({ success: true, message: 'Installation started', data: started });
});

// Each refusal from recordInstallation maps to its own status and message.
const REPORT_FAILURES = {
  REQUEST_NOT_FOUND: () => [404, 'Installation request not found'],
  NOT_ASSIGNED_TO_YOU: () => [403, 'This installation is not assigned to you'],
  ILLEGAL_TRANSITION: (r) => [400, `Cannot report a ${r.status} installation`],
  METER_NOT_FOUND: () => [404, 'Meter not found'],
  METER_NOT_YOURS: () => [400, 'That meter is not assigned to you'],
  METER_NOT_INSTALLERS: () => [400, "That meter is not assigned to this job's installer"],
  PHASE_MISMATCH: (r) => [400, `Meter type mismatch. Required: ${r.required}, provided: ${r.provided}`],
  METER_WRONG_DISCO: () => [400, "That meter belongs to a different disco's stock than this installation"],
  SEAL_EXISTS: () => [409, 'Seal number already exists']
};

// The assigned installer completes their own job. SUPERVISOR, ADMIN and
// SUPERADMIN may complete any assigned job in a disco they can access; the
// installer stays on record and completedBy records who submitted.
const reportInstallation = asyncHandler(async (req, res) => {
  const byAssignee = req.user.role === 'INSTALLER';
  if (!byAssignee && !(await loadAccessibleRequest(req, res))) return;

  const result = await InstallationRequest.recordInstallation({
    ...req.body,
    requestId: req.params.id,
    completedById: req.user.id,
    byAssignee
  });

  if (result.error) {
    const [status, message] = REPORT_FAILURES[result.error](result);
    return res.status(status).json({ success: false, message });
  }

  res.json({
    success: true,
    message: `Installation completed with meter ${result.meterNumber}`,
    data: result.request
  });
});

// Installing from a meter in hand, with no job assigned first.
const FIELD_FAILURES = {
  METER_NOT_FOUND: () => [404, 'Meter not found'],
  METER_NOT_YOURS: () => [400, 'That meter is not assigned to you'],
  DISCO_NOT_PROFILED: (r) => [403, `You aren't profiled for ${r.discoCode}, this meter's disco`],
  MISSING_CUSTOMER_FIELDS: (r) => [400, `This account is new. Enter the ${r.missing.join(', ')}.`],
  ACCOUNT_UNAVAILABLE: (r) => [409, r.reason]
};

const sendFieldFailure = (res, result) => {
  const map = FIELD_FAILURES[result.error] || REPORT_FAILURES[result.error];
  const [status, message] = map(result);
  return res.status(status).json({ success: false, message, ...(result.missing ? { missing: result.missing } : {}) });
};

const lookupFieldAccount = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;
  const result = await FieldInstallationService.lookup(req.user, q);
  if (result.error) return sendFieldFailure(res, result);
  return res.json({ success: true, data: result });
});

const installFromMeter = asyncHandler(async (req, res) => {
  const result = await FieldInstallationService.install(req.user, req.body);
  if (result.error) return sendFieldFailure(res, result);

  return res.status(201).json({
    success: true,
    message: `Installation completed with meter ${result.meterNumber}`,
    data: result.request
  });
});

const reportFailure = asyncHandler(async (req, res) => {
  const failed = await InstallationRequest.recordFailure(req.params.id, req.user.id, req.body.reason);

  if (!failed) {
    return res.status(400).json({
      success: false,
      message: 'Installation must be ASSIGNED to you or in progress to report a failure'
    });
  }

  res.json({ success: true, message: 'Failure recorded', data: failed });
});

/* ---------------------------- export ----------------------------- */

const exportInstallationResponse = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;

  const disco = await resolveAccessibleDisco(req, res, req.params.discoCode);
  if (!disco) return;

  const template = Disco.getExportTemplate(disco, 'installationResponse');
  if (!template) {
    return res.status(400).json({
      success: false,
      message: `Disco ${disco.code} has no installationResponse export template configured`
    });
  }

  const statuses = q.includeExported ? ['INSTALLED', 'EXPORTED'] : ['INSTALLED'];
  const rows = await InstallationRequest.findForExport({
    discoId: disco.id,
    statuses,
    from: q.from,
    to: q.to
  });

  if (rows.length === 0) {
    return res.status(404).json({ success: false, message: 'No installations found to export' });
  }

  const buffer = InstallationExportService.buildWorkbook(rows, template);
  const fileName = InstallationExportService.buildFileName(template, disco.code);

  // The export batch is recorded, and rows are marked, *before* the file is sent.
  // Doing it afterwards risks marking work as delivered when the send failed.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const batch = await ExportBatch.create(
      {
        discoId: disco.id,
        discoCode: disco.code,
        filters: { statuses, from: q.from || null, to: q.to || null },
        rowCount: rows.length,
        fileName,
        markedExported: Boolean(q.markExported),
        generatedBy: req.user ? req.user.id : null
      },
      client
    );

    if (q.markExported) {
      await InstallationRequest.markExported(rows.map((r) => r.id), batch.id, client);
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  return res.send(buffer);
});

const listExportBatches = asyncHandler(async (req, res) => {
  const q = req.validatedQuery || req.query;

  const scope = await resolveListScope(req, res, q.discoCode);
  if (!scope) return;

  const { batches, pagination } = await ExportBatch.findAll({
    page: Number(q.page || 1),
    limit: Number(q.limit || 20),
    discoIds: scope.discoIds
  });

  res.json({ success: true, data: batches, pagination });
});

/** Mark rows as delivered after the sheet has actually been emailed to the disco. */
const markExportSent = asyncHandler(async (req, res) => {
  const disco = await resolveAccessibleDisco(req, res, req.params.discoCode);
  if (!disco) return;

  const batch = await ExportBatch.findById(req.body.exportBatchId);
  if (!batch || batch.discoId !== disco.id) {
    return res.status(404).json({ success: false, message: 'Export batch not found for this disco' });
  }

  const rows = await InstallationRequest.findForExport({
    discoId: disco.id,
    statuses: ['INSTALLED'],
    from: batch.filters.from,
    to: batch.filters.to
  });

  const marked = await InstallationRequest.markExported(rows.map((r) => r.id), batch.id);

  res.json({
    success: true,
    message: `Marked ${marked.length} installation(s) as exported`,
    data: { exportBatchId: batch.id, markedCount: marked.length }
  });
});

module.exports = {
  createInstallationRequest,
  getInstallations,
  searchInstallations,
  getInstallationStatistics,
  getInstallationById,
  cancelInstallation,
  revertInstallation,
  updateInstallationSeal,
  listSealDuplicates,
  getCustomExportFields,
  customExport,
  getMyJobs,
  getMyMeters,
  startInstallation,
  reportInstallation,
  lookupFieldAccount,
  installFromMeter,
  reportFailure,
  exportInstallationResponse,
  listExportBatches,
  markExportSent
};
