const express = require('express');
const { validate, validateQuery, validateParams, schemas } = require('../middleware/validation');
const { authenticate, authorize } = require('../middleware/auth');
const installationController = require('../controllers/installationController');

const router = express.Router();

/**
 * @swagger
 * tags:
 *   name: Installations
 *   description: >
 *     Disco-agnostic installation requests: the admin view, the installer's own
 *     work, and the response sheet sent back to the disco.
 */

/*
 * Route order matters: every literal path is registered before '/:id', so
 * '/statistics', '/exports' and '/me/...' are not swallowed by the id matcher.
 */

/**
 * @swagger
 * /installations:
 *   get:
 *     summary: List installation requests
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: discoCode
 *         schema: { type: string }
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [PENDING, ASSIGNED, IN_PROGRESS, INSTALLED, EXPORTED, FAILED, CANCELLED] }
 *       - in: query
 *         name: installerId
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Paginated installation requests
 */
router.get(
  '/',
  authenticate,
  authorize(['SUPERADMIN', 'ADMIN', 'SUPERVISOR']),
  validateQuery(schemas.getInstallationsQuery),
  installationController.getInstallations
);

/**
 * @swagger
 * /installations:
 *   post:
 *     summary: Manually add one pending installation
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [discoCode, accountNumber, customerName]
 *             properties:
 *               discoCode: { type: string, example: ABA_POWER }
 *               accountNumber: { type: string, example: "4571086214" }
 *               customerName: { type: string, example: ISAAC ISAAC }
 *               customerPhone: { type: string, example: "08149454601" }
 *               customerEmail: { type: string, format: email }
 *               customerAddress: { type: string, example: 3 NWACHUKWU STREET, ABA NORTH }
 *               feederName: { type: string, example: ABA GRA 11KV }
 *               transformerName: { type: string, example: JOHNSON }
 *               transformerCode: { type: string }
 *               region: { type: string }
 *               area: { type: string }
 *               meterType:
 *                 type: string
 *                 enum: [SINGLE PHASE, THREE PHASE]
 *               installationPosition: { type: string, example: HIGH WALL }
 *               meterVendor: { type: string, example: MASTER ENERGY }
 *     responses:
 *       201:
 *         description: Installation request created
 *       400:
 *         description: Account already exists for this disco
 */
router.post(
  '/',
  authenticate,
  authorize(['SUPERADMIN', 'ADMIN', 'SUPERVISOR']),
  validate(schemas.createInstallationRequest),
  installationController.createInstallationRequest
);

/**
 * @swagger
 * /installations/statistics:
 *   get:
 *     summary: Counts per status, optionally for one disco
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: discoCode
 *         schema: { type: string }
 *         example: ABA_POWER
 *     responses:
 *       200:
 *         description: Status counts
 */
router.get(
  '/statistics',
  authenticate,
  authorize(['SUPERADMIN', 'ADMIN', 'SUPERVISOR']),
  validateQuery(schemas.installationStatsQuery),
  installationController.getInstallationStatistics
);

/**
 * @swagger
 * /installations/search:
 *   get:
 *     summary: Search installation requests by account number or customer name
 *     description: >
 *       Matches q as a substring across account_number, customer_name and
 *       meter_number. Backed by a GIN trigram index. Registered before /:id so
 *       this literal path isn't swallowed by the id matcher.
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema: { type: string }
 *         example: Isreal
 *       - in: query
 *         name: discoCode
 *         schema: { type: string }
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [PENDING, ASSIGNED, IN_PROGRESS, INSTALLED, EXPORTED, FAILED, CANCELLED] }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *     responses:
 *       200:
 *         description: Paginated matches
 */
router.get(
  '/search',
  authenticate,
  authorize(['SUPERADMIN', 'ADMIN', 'SUPERVISOR']),
  validateQuery(schemas.installationSearchQuery),
  installationController.searchInstallations
);

/**
 * @swagger
 * /installations/seal-duplicates:
 *   get:
 *     summary: List installations sharing a seal number (SUPERADMIN only)
 *     description: >
 *       Groups installations whose seal numbers have the same digits (letters
 *       and symbols are ignored). These were recorded before duplicate seals
 *       were refused; correct them with PATCH /installations/{id}/seal.
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: "[{ digits, installations: [...] }], one entry per clashing seal"
 */
router.get(
  '/seal-duplicates',
  authenticate,
  authorize(['SUPERADMIN']),
  installationController.listSealDuplicates
);

/**
 * @swagger
 * /installations/custom-export/fields:
 *   get:
 *     summary: What the custom export can show, filter and group on
 *     description: >
 *       Every field the caller's role may use (key, label, section, type, filter
 *       operators, whether it can be grouped on, enum values, default column),
 *       plus date presets, date buckets, metrics, formats and row limits. Build
 *       the export screen from this.
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: The catalogue
 */
router.get(
  '/custom-export/fields',
  authenticate,
  authorize(['SUPERADMIN', 'ADMIN', 'SUPERVISOR']),
  installationController.getCustomExportFields
);

/**
 * @swagger
 * /installations/custom-export:
 *   post:
 *     summary: Export installations with chosen columns, filters and grouping
 *     description: >
 *       Returns an Excel workbook (Data, optional Totals, Summary sheets) or a
 *       CSV (rows, or the totals when groupBy is set). Filters are ANDed. Date
 *       filters are whole calendar days in Lagos time, both ends included.
 *       Limited to the caller's discos. At most 100,000 rows for Excel and
 *       500,000 for CSV.
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               format: { type: string, enum: [xlsx, csv], default: xlsx }
 *               discoCodes: { type: array, items: { type: string }, example: [ABA_POWER] }
 *               columns: { type: array, items: { type: string }, example: [accountNumber, customerName, status, installerName, reportedAt] }
 *               filters:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     field: { type: string, example: reportedAt }
 *                     op: { type: string, example: between }
 *                     value: { example: ["2026-10-01", "2026-10-12"] }
 *               groupBy: { type: array, items: { type: string }, example: ["installerName", "reportedAt:week"] }
 *               metrics: { type: array, items: { type: string }, example: [count, withPicture] }
 *               sort:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     field: { type: string }
 *                     dir: { type: string, enum: [asc, desc] }
 *     responses:
 *       200:
 *         description: The .xlsx or .csv file
 *       400:
 *         description: Invalid request (every problem listed in errors), or too many rows
 *       403:
 *         description: A requested disco the caller can't access
 *       404:
 *         description: No installations match, or unknown disco
 */
router.post(
  '/custom-export',
  authenticate,
  authorize(['SUPERADMIN', 'ADMIN', 'SUPERVISOR']),
  validate(schemas.installationCustomExport),
  installationController.customExport
);

/**
 * @swagger
 * /installations/exports:
 *   get:
 *     summary: List generated response sheets
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *       - in: query
 *         name: discoCode
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Paginated export batches
 */
router.get(
  '/exports',
  authenticate,
  authorize(['SUPERADMIN', 'ADMIN', 'SUPERVISOR']),
  validateQuery(schemas.getExportBatchesQuery),
  installationController.listExportBatches
);

/**
 * @swagger
 * /installations/me/jobs:
 *   get:
 *     summary: The installations assigned to the calling installer
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [ASSIGNED, IN_PROGRESS, INSTALLED, FAILED, EXPORTED]
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: The installer's own jobs
 */
router.get(
  '/me/jobs',
  authenticate,
  authorize(['INSTALLER']),
  validateQuery(schemas.getMyJobsQuery),
  installationController.getMyJobs
);

/**
 * @swagger
 * /installations/me/account-lookup:
 *   get:
 *     summary: Check an account before installing a meter you hold (INSTALLER)
 *     description: >
 *       The disco is the meter's. state is NEW (not in the disco's list: enter
 *       the customer), AVAILABLE (pending and unassigned: its customer details
 *       are returned), YOURS (already your open job) or UNAVAILABLE (with a
 *       reason; nothing about another installer's job is shown).
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: query, name: meterNumber, required: true, schema: { type: string } }
 *       - { in: query, name: accountNumber, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: "{ state, discoCode, meterType, reason?, job? }"
 *       400:
 *         description: The meter is not assigned to you
 *       403:
 *         description: Not profiled for the meter's disco
 */
router.get(
  '/me/account-lookup',
  authenticate,
  authorize(['INSTALLER']),
  validateQuery(schemas.fieldAccountLookupQuery),
  installationController.lookupFieldAccount
);

/**
 * @swagger
 * /installations/me/install:
 *   post:
 *     summary: Complete an installation from a meter you hold (INSTALLER)
 *     description: >
 *       For an account with no job assigned to you. A new account is created
 *       with the customer details given (name, phone and address required); a
 *       pending, unassigned one is assigned to you; then it's completed with
 *       the same rules as POST /installations/{id}/report, in one transaction.
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [accountNumber, meterNumber, sealNumber]
 *             properties:
 *               accountNumber: { type: string }
 *               customerName: { type: string }
 *               customerPhone: { type: string }
 *               customerAddress: { type: string }
 *               meterNumber: { type: string }
 *               sealNumber: { type: string }
 *     responses:
 *       201:
 *         description: Installation completed
 *       400:
 *         description: Validation, missing customer details, or a meter not assigned to you
 *       409:
 *         description: Account unavailable, or seal number already exists
 */
router.post(
  '/me/install',
  authenticate,
  authorize(['INSTALLER']),
  validate(schemas.fieldInstallation),
  installationController.installFromMeter
);

/**
 * @swagger
 * /installations/me/meters:
 *   get:
 *     summary: The meters currently in the calling installer's hands
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 50 }
 *       - in: query
 *         name: phaseType
 *         schema:
 *           type: string
 *           enum: [SINGLE PHASE, THREE PHASE]
 *     responses:
 *       200:
 *         description: The installer's assigned meter stock
 */
router.get(
  '/me/meters',
  authenticate,
  authorize(['INSTALLER']),
  validateQuery(schemas.getMyMetersQuery),
  installationController.getMyMeters
);

/**
 * @swagger
 * /installations/export/{discoCode}:
 *   get:
 *     summary: Download a disco's response sheet
 *     description: >
 *       Generates the disco's exact column layout from its stored export template.
 *       With markExported=true the included rows move to EXPORTED in the same
 *       transaction that records the batch.
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: discoCode
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: markExported
 *         schema: { type: boolean, default: false }
 *       - in: query
 *         name: includeExported
 *         schema: { type: boolean, default: false }
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date }
 *     responses:
 *       200:
 *         description: XLSX response sheet
 *       404:
 *         description: Disco not found, or nothing to export
 */
router.get(
  '/export/:discoCode',
  authenticate,
  authorize(['SUPERADMIN', 'ADMIN', 'SUPERVISOR']),
  validateParams(schemas.discoCodeParam),
  validateQuery(schemas.exportInstallationsQuery),
  installationController.exportInstallationResponse
);

/**
 * @swagger
 * /installations/export/{discoCode}/mark-sent:
 *   post:
 *     summary: Mark a generated export's rows as delivered
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: discoCode
 *         required: true
 *         schema: { type: string }
 *         example: ABA_POWER
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [exportBatchId]
 *             properties:
 *               exportBatchId:
 *                 type: integer
 *                 description: id from GET /installations/exports
 *                 example: 1
 *     responses:
 *       200:
 *         description: Rows marked as exported
 */
router.post(
  '/export/:discoCode/mark-sent',
  authenticate,
  authorize(['SUPERADMIN', 'ADMIN', 'SUPERVISOR']),
  validateParams(schemas.discoCodeParam),
  validate(schemas.markExportSent),
  installationController.markExportSent
);

/**
 * @swagger
 * /installations/{id}/start:
 *   patch:
 *     summary: Mark one of your assigned jobs as started
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *         example: 1
 *     responses:
 *       200:
 *         description: Installation started
 *       400:
 *         description: Not assigned to you, or not in ASSIGNED state
 */
router.patch(
  '/:id/start',
  authenticate,
  authorize(['INSTALLER']),
  validateParams(schemas.idParam),
  installationController.startInstallation
);

/**
 * @swagger
 * /installations/{id}/report:
 *   post:
 *     summary: Report a completed installation
 *     description: >
 *       The assigned installer completes their own job. A SUPERVISOR, ADMIN or
 *       SUPERADMIN may complete any ASSIGNED or IN_PROGRESS job in a disco they
 *       can access, on the installer's behalf: the installer stays the installer
 *       of record (installedBy) and completedBy records who submitted. The meter
 *       named must currently be assigned to the job's installer and match the
 *       recommended phase. On success the request becomes INSTALLED and the
 *       meter becomes USED/INSTALLED in the same transaction. The seal number
 *       must contain digits, and its digits must not match any seal already
 *       reported on another installation (letters and symbols are ignored, so
 *       'SL-004512' and '004512' are the same seal).
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *         example: 1
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [meterNumber, sealNumber]
 *             properties:
 *               meterNumber: { type: string, example: "0239110006909" }
 *               sealNumber: { type: string, example: "APLE0099123" }
 *               installationDate: { type: string, format: date }
 *               latitude: { type: number, example: 5.1066 }
 *               longitude: { type: number, example: 7.3667 }
 *               installationPhotoUrl: { type: string }
 *               discoSupervisor: { type: string }
 *               notes: { type: string }
 *     responses:
 *       200:
 *         description: Installation recorded
 *       400:
 *         description: Meter not held by the job's installer, phase mismatch, or illegal transition
 *       403:
 *         description: (installer) Installation is not assigned to you
 *       404:
 *         description: Installation or meter not found
 *       409:
 *         description: Seal number already exists
 */
router.post(
  '/:id/report',
  authenticate,
  authorize(['INSTALLER', 'SUPERVISOR', 'ADMIN', 'SUPERADMIN']),
  validateParams(schemas.idParam),
  validate(schemas.reportInstallation),
  installationController.reportInstallation
);

/**
 * @swagger
 * /installations/{id}/fail:
 *   post:
 *     summary: Report a failed attempt
 *     description: The meter stays assigned to the installer so the job can be retried.
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *         example: 2
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason:
 *                 type: string
 *                 minLength: 3
 *                 example: Customer premises locked, no access on site visit
 *     responses:
 *       200:
 *         description: Failure recorded
 */
router.post(
  '/:id/fail',
  authenticate,
  authorize(['INSTALLER']),
  validateParams(schemas.idParam),
  validate(schemas.reportInstallationFailure),
  installationController.reportFailure
);

/**
 * @swagger
 * /installations/{id}/cancel:
 *   patch:
 *     summary: Cancel a pending or assigned installation
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *         example: 5
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason:
 *                 type: string
 *                 example: Customer no longer requires the meter
 *     responses:
 *       200:
 *         description: Installation cancelled
 */
router.patch(
  '/:id/cancel',
  authenticate,
  authorize(['SUPERADMIN', 'ADMIN', 'SUPERVISOR']),
  validateParams(schemas.idParam),
  validate(schemas.cancelInstallation),
  installationController.cancelInstallation
);

/**
 * @swagger
 * /installations/{id}/revert:
 *   post:
 *     summary: Undo a completed installation (SUPERADMIN only)
 *     description: >
 *       Puts an INSTALLED job back to PENDING and unassigned, returns its meter
 *       to stock (AVAILABLE, unassigned), and clears its recorded revenue, as if
 *       it had never been assigned or installed. Refused for EXPORTED jobs,
 *       which have already been reported to the disco.
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason: { type: string, example: Installed at the wrong address }
 *     responses:
 *       200:
 *         description: Installation reverted to PENDING
 *       400:
 *         description: The installation is not INSTALLED
 *       404:
 *         description: Installation not found
 *       409:
 *         description: Already exported to the disco
 */
router.post(
  '/:id/revert',
  authenticate,
  authorize(['SUPERADMIN']),
  validateParams(schemas.idParam),
  validate(schemas.revertInstallation),
  installationController.revertInstallation
);

/**
 * @swagger
 * /installations/{id}/seal:
 *   patch:
 *     summary: Correct the seal number on a completed installation (SUPERADMIN only)
 *     description: >
 *       For INSTALLED or EXPORTED jobs, typically to clear a duplicate seal. The
 *       new seal must contain digits and its digits must not match any other
 *       installation's seal. An EXPORTED job's sheet already sent to the disco
 *       still shows the old seal.
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [sealNumber]
 *             properties:
 *               sealNumber: { type: string, example: "APLE0099124" }
 *               reason: { type: string, example: Installer mistyped the seal }
 *     responses:
 *       200:
 *         description: Seal number updated
 *       400:
 *         description: The installation is not completed, or the seal has no digits
 *       404:
 *         description: Installation not found
 *       409:
 *         description: Seal number already exists
 */
router.patch(
  '/:id/seal',
  authenticate,
  authorize(['SUPERADMIN']),
  validateParams(schemas.idParam),
  validate(schemas.updateInstallationSeal),
  installationController.updateInstallationSeal
);

/**
 * @swagger
 * /installations/{id}:
 *   get:
 *     summary: Get one installation request
 *     description: An installer may only read a job assigned to them.
 *     tags: [Installations]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *         example: 1
 *     responses:
 *       200:
 *         description: Installation request
 *       403:
 *         description: Not assigned to you
 *       404:
 *         description: Not found
 */
router.get(
  '/:id',
  authenticate,
  authorize(['SUPERADMIN', 'ADMIN', 'SUPERVISOR', 'INSTALLER']),
  validateParams(schemas.idParam),
  installationController.getInstallationById
);

module.exports = router;
