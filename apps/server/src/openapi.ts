import { ERROR_CODES, WEBHOOK_EVENTS } from '@trustedpayer/shared';
import { env } from './env.js';

/**
 * OpenAPI 3.1 description of the public API. Hand-written so the contract is a deliberate artifact
 * rather than a reflection of the current handler signatures; `packages/sdk` is generated from it
 * and `docs/API.md` links to it.
 */

const errorResponse = {
  description: 'Error envelope',
  content: {
    'application/json': {
      schema: { $ref: '#/components/schemas/ErrorEnvelope' },
    },
  },
};

const json = (schemaRef: string, description = 'Success') => ({
  description,
  content: { 'application/json': { schema: { $ref: `#/components/schemas/${schemaRef}` } } },
});

const jsonBody = (schema: Record<string, unknown>, required = true) => ({
  required,
  content: { 'application/json': { schema } },
});

const disputeIdParam = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
  description: 'Dispute id',
};

const idempotencyHeader = {
  name: 'Idempotency-Key',
  in: 'header',
  required: false,
  schema: { type: 'string' },
  description: 'Replay-safe key. A repeated key with the same body returns the original response.',
};

const commonResponses = {
  '400': errorResponse,
  '401': errorResponse,
  '403': errorResponse,
  '404': errorResponse,
  '409': errorResponse,
  '422': errorResponse,
  '429': errorResponse,
};

export const openapiDocument = {
  openapi: '3.1.0',
  info: {
    title: 'TrustedPayer Dispute Resolution Engine API',
    version: '1.0.0',
    description: [
      'Escrow dispute resolution across three tiers: peer negotiation, admin adjudication and binding arbitration.',
      '',
      '**Authentication.** Browser clients use an httpOnly session cookie; API, mobile and SDK callers send',
      '`Authorization: Bearer <accessToken>`. Integrators use `x-api-key` against the `/sandbox/v1` surface.',
      '',
      '**Errors.** Every failure returns `{ error: { code, message, details?, requestId } }` with a machine-readable code.',
      '',
      '**Idempotency.** All mutating endpoints accept `Idempotency-Key`.',
      '',
      '**Concurrency.** Dispute mutations may send the `version` they read; a mismatch returns `409 VERSION_CONFLICT`.',
    ].join('\n'),
    license: { name: 'Proprietary' },
  },
  servers: [
    { url: `${env.PUBLIC_API_URL}/api/v1`, description: 'This deployment' },
    { url: 'http://localhost:4000/api/v1', description: 'Local development' },
  ],
  tags: [
    { name: 'Auth', description: 'Registration, login, refresh, session' },
    { name: 'Disputes', description: 'Lifecycle, chat, proposals, conditions, returns' },
    { name: 'Arbitration', description: 'Tier 3: evidence vault, transmission, rulings, disbursement' },
    { name: 'Admin', description: 'Tier 2 adjudication, config registry, audit' },
    { name: 'Sandbox', description: 'API keys, webhooks and the integrator API' },
    { name: 'Platform', description: 'Config, files, wallet, notifications, health' },
  ],
  paths: {
    '/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Create an account',
        requestBody: jsonBody({
          type: 'object',
          required: ['name', 'email', 'password'],
          properties: {
            name: { type: 'string', minLength: 2 },
            email: { type: 'string', format: 'email' },
            password: { type: 'string', minLength: 8 },
            role: { type: 'string', enum: ['buyer', 'seller', 'integrator'] },
          },
        }),
        responses: { '201': json('Session', 'Session issued'), ...commonResponses },
      },
    },
    '/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Sign in',
        requestBody: jsonBody({
          type: 'object',
          required: ['email', 'password'],
          properties: { email: { type: 'string', format: 'email' }, password: { type: 'string' } },
        }),
        responses: { '200': json('Session'), ...commonResponses },
      },
    },
    '/auth/refresh': {
      post: { tags: ['Auth'], summary: 'Rotate the refresh token', responses: { '200': json('Session'), ...commonResponses } },
    },
    '/auth/logout': { post: { tags: ['Auth'], summary: 'Revoke the session', responses: { '200': { description: 'Signed out' } } } },
    '/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'Current user and wallet',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
        responses: { '200': { description: 'Current user' }, ...commonResponses },
      },
    },

    '/config/public': {
      get: {
        tags: ['Platform'],
        summary: 'Public config and domain vocabularies',
        description: 'Everything a client needs to render forms without hard-coding domain constants.',
        responses: { '200': { description: 'Public configuration' } },
      },
    },
    '/transactions': {
      get: {
        tags: ['Platform'],
        summary: 'Transactions visible to the caller',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Transaction list' }, ...commonResponses },
      },
    },
    '/files/{fileId}': {
      get: {
        tags: ['Platform'],
        summary: 'Download a file',
        description:
          'Access is re-derived from the dispute and vault state: a sealed evidence file is served only to its uploader or an admin.',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'fileId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '200': { description: 'File stream' }, ...commonResponses },
      },
    },
    '/wallet': {
      get: { tags: ['Platform'], summary: 'Wallet balance and ledger', security: [{ bearerAuth: [] }], responses: { '200': json('Wallet'), ...commonResponses } },
    },
    '/wallet/topup': {
      post: {
        tags: ['Platform'],
        summary: 'Top up the wallet (demo/sandbox)',
        security: [{ bearerAuth: [] }],
        requestBody: jsonBody({ type: 'object', required: ['amount'], properties: { amount: { type: 'integer', minimum: 1 } } }),
        responses: { '200': json('Wallet'), ...commonResponses },
      },
    },
    '/notifications': {
      get: { tags: ['Platform'], summary: 'In-app notifications', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Notifications' }, ...commonResponses } },
    },
    '/notifications/read': {
      post: { tags: ['Platform'], summary: 'Mark notifications read', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Marked' }, ...commonResponses } },
    },

    '/disputes': {
      get: {
        tags: ['Disputes'],
        summary: 'List disputes',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'status', in: 'query', schema: { type: 'string' } },
          { name: 'tier', in: 'query', schema: { type: 'integer', enum: [1, 2, 3] } },
          { name: 'role', in: 'query', schema: { type: 'string', enum: ['buyer', 'seller'] } },
          { name: 'search', in: 'query', schema: { type: 'string' } },
          { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1 } },
          { name: 'pageSize', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } },
        ],
        responses: { '200': json('DisputePage'), ...commonResponses },
      },
      post: {
        tags: ['Disputes'],
        summary: 'Open a dispute on a transaction',
        security: [{ bearerAuth: [] }],
        parameters: [idempotencyHeader],
        requestBody: jsonBody({
          type: 'object',
          required: ['transactionId', 'reason', 'description'],
          properties: {
            transactionId: { type: 'string', format: 'uuid' },
            reason: { type: 'string' },
            description: { type: 'string', minLength: 10 },
            preferredResolution: { type: 'string', nullable: true },
          },
        }),
        responses: { '201': json('Dispute'), ...commonResponses },
      },
    },
    '/disputes/{id}': {
      get: {
        tags: ['Disputes'],
        summary: 'Dispute detail, serialized for the calling viewer',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam],
        responses: { '200': json('Dispute'), ...commonResponses },
      },
    },
    '/disputes/{id}/messages': {
      get: {
        tags: ['Disputes'],
        summary: 'Chat thread',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam],
        responses: { '200': { description: 'Messages' }, ...commonResponses },
      },
      post: {
        tags: ['Disputes'],
        summary: 'Post a message or attachment',
        description: 'Accepts JSON (`{text}`) or multipart with files. `text` may be null on attachment-only messages.',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam, idempotencyHeader],
        responses: { '201': { description: 'Message' }, ...commonResponses },
      },
    },
    '/disputes/{id}/proposals': {
      post: {
        tags: ['Disputes'],
        summary: 'Table a proposal or counter-proposal',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam, idempotencyHeader],
        requestBody: jsonBody({
          type: 'object',
          required: ['type'],
          properties: {
            track: { type: 'string', enum: ['tier1', 'work', 'proposed_changes'] },
            type: { type: 'string', enum: ['cancellation', 'revision', 'replacement', 'discount_refund'] },
            buyerAmount: { type: 'integer' },
            sellerAmount: { type: 'integer' },
            conditionText: { type: 'string', nullable: true },
            turnaroundHours: { type: 'integer', nullable: true },
            notes: { type: 'string', nullable: true },
            supersedesId: { type: 'string', format: 'uuid', nullable: true },
            version: { type: 'integer', description: 'Optimistic concurrency token' },
          },
        }),
        responses: { '201': { description: 'Proposal created' }, ...commonResponses },
      },
    },
    '/disputes/{id}/proposals/{proposalId}/accept': {
      post: {
        tags: ['Disputes'],
        summary: 'Accept a proposal (universal acceptance controller)',
        description:
          'Acceptance is recorded per party. When both have accepted, prior unfulfilled conditions are superseded (clean slate) and the resolution track executes.',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam, { name: 'proposalId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }, idempotencyHeader],
        requestBody: jsonBody({ type: 'object', required: ['acknowledged'], properties: { acknowledged: { type: 'boolean' } } }),
        responses: { '200': { description: 'Acceptance recorded' }, ...commonResponses },
      },
    },
    '/disputes/{id}/proposals/{proposalId}/decline': {
      post: {
        tags: ['Disputes'],
        summary: 'Decline a proposal',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam, { name: 'proposalId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '200': json('Dispute'), ...commonResponses },
      },
    },
    '/disputes/{id}/escalate': {
      post: {
        tags: ['Disputes'],
        summary: 'Escalate to Tier 2',
        description: 'Escalating before the Tier 1 window lapses charges the escalation fee and places the Tier 2 fee as a lien.',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam, idempotencyHeader],
        responses: { '200': json('Dispute'), ...commonResponses },
      },
    },
    '/disputes/{id}/resolution/accept': {
      post: {
        tags: ['Disputes'],
        summary: 'Accept the admin resolution',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam],
        responses: { '200': { description: 'Acceptance recorded' }, ...commonResponses },
      },
    },
    '/disputes/{id}/conditions/{conditionId}/proof': {
      post: {
        tags: ['Disputes'],
        summary: 'Submit proof of fulfilment',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam, { name: 'conditionId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '201': json('Dispute'), ...commonResponses },
      },
    },
    '/disputes/{id}/conditions/{conditionId}/verify': {
      post: {
        tags: ['Disputes'],
        summary: 'Verify submitted proof',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam, { name: 'conditionId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '200': json('Dispute'), ...commonResponses },
      },
    },
    '/disputes/{id}/conditions/{conditionId}/reject': {
      post: {
        tags: ['Disputes'],
        summary: 'Reject submitted proof',
        description: 'Past the rejection bounce limit the condition escalates to binding admin review.',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam, { name: 'conditionId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { '200': { description: 'Rejection recorded' }, ...commonResponses },
      },
    },
    '/disputes/{id}/return/tracking': {
      post: {
        tags: ['Disputes'],
        summary: 'Buyer submits return tracking',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam],
        responses: { '200': json('Dispute'), ...commonResponses },
      },
    },
    '/disputes/{id}/return/confirm': {
      post: { tags: ['Disputes'], summary: 'Seller confirms receipt', security: [{ bearerAuth: [] }], parameters: [disputeIdParam], responses: { '200': json('Dispute'), ...commonResponses } },
    },
    '/disputes/{id}/return/reject': {
      post: { tags: ['Disputes'], summary: 'Seller rejects the return', security: [{ bearerAuth: [] }], parameters: [disputeIdParam], responses: { '200': json('Dispute'), ...commonResponses } },
    },
    '/disputes/{id}/return/waive': {
      post: { tags: ['Disputes'], summary: 'Seller waives the return requirement', security: [{ bearerAuth: [] }], parameters: [disputeIdParam], responses: { '200': json('Dispute'), ...commonResponses } },
    },

    '/disputes/{id}/arbitration/options': {
      get: { tags: ['Arbitration'], summary: 'Providers and filing-fee quotes', security: [{ bearerAuth: [] }], parameters: [disputeIdParam], responses: { '200': { description: 'Options' }, ...commonResponses } },
    },
    '/disputes/{id}/arbitration': {
      post: {
        tags: ['Arbitration'],
        summary: 'Escalate to Tier 3',
        description: 'Freezes chat, proposals and revisions, voids proposal quotas and freezes the escrow principal.',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam, idempotencyHeader],
        responses: { '201': json('Dispute'), ...commonResponses },
      },
    },
    '/disputes/{id}/arbitration/fee': {
      post: { tags: ['Arbitration'], summary: 'Deposit the filing fee', security: [{ bearerAuth: [] }], parameters: [disputeIdParam], responses: { '200': json('Dispute'), ...commonResponses } },
    },
    '/disputes/{id}/evidence': {
      get: {
        tags: ['Arbitration'],
        summary: 'Evidence vault, filtered for the caller',
        description: 'While sealed a party sees only their own uploads (including their own platform dossiers); admins see everything.',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam],
        responses: { '200': { description: 'Evidence list' }, ...commonResponses },
      },
      post: {
        tags: ['Arbitration'],
        summary: 'Upload evidence',
        description: 'The responding party may upload until their window expires; afterwards uploads are refused with 409.',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam, idempotencyHeader],
        responses: { '201': { description: 'Evidence stored' }, ...commonResponses },
      },
    },
    '/disputes/{id}/evidence/{evidenceId}': {
      delete: { tags: ['Arbitration'], summary: 'Remove your own evidence before transmission', security: [{ bearerAuth: [] }], parameters: [disputeIdParam, { name: 'evidenceId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '200': { description: 'Removed' }, ...commonResponses } },
    },
    '/disputes/{id}/dossier': {
      post: {
        tags: ['Arbitration'],
        summary: 'Generate the certified platform dossier',
        description: 'A platform record, not party evidence: it never satisfies the both-submitted transmission gate.',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam],
        responses: { '200': { description: 'Dossier reference and hash' }, ...commonResponses },
      },
    },
    '/disputes/{id}/arbitration/transmit': {
      post: {
        tags: ['Arbitration'],
        summary: 'Compile and transmit the dossier',
        description:
          '403 unless the caller is the requesting party or an admin. 409 `EVIDENCE_WINDOW_ACTIVE` while the responding party still has an unexpired window and has not submitted.',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam, idempotencyHeader],
        responses: { '200': json('Dispute'), ...commonResponses },
      },
    },
    '/disputes/{id}/arbitration/supplemental': {
      post: { tags: ['Arbitration'], summary: 'Arbitrator requests supplemental evidence', security: [{ bearerAuth: [] }], parameters: [disputeIdParam], responses: { '201': json('Dispute'), ...commonResponses } },
    },
    '/disputes/{id}/arbitration/ruling': {
      post: {
        tags: ['Arbitration'],
        summary: 'Deliver the binding award',
        description: 'Requires `confirmPhrase: "CONFIRM"`, a balanced allocation and a fee-bearer split equal to the filing fee.',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam, idempotencyHeader],
        responses: { '201': json('Dispute'), ...commonResponses },
      },
    },
    '/disputes/{id}/arbitration/disburse': {
      post: { tags: ['Arbitration'], summary: 'Disburse after cooling-off / condition fulfilment', security: [{ bearerAuth: [] }], parameters: [disputeIdParam], responses: { '200': json('Dispute'), ...commonResponses } },
    },

    '/admin/overview': { get: { tags: ['Admin'], summary: 'Queue and SLA counters', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Overview' }, ...commonResponses } } },
    '/admin/disputes/{id}': { get: { tags: ['Admin'], summary: 'Full case file', security: [{ bearerAuth: [] }], parameters: [disputeIdParam], responses: { '200': json('Dispute'), ...commonResponses } } },
    '/admin/disputes/{id}/resolution': {
      post: {
        tags: ['Admin'],
        summary: 'Issue the Tier 2 resolution',
        description:
          'Supports append/amend/override condition modes, the dynamic sequencer with its dependency graph, blueprint core-node restoration and fee/penalty allocation. When all conditions are already satisfied this executes immediately as a final adjudication.',
        security: [{ bearerAuth: [] }],
        parameters: [disputeIdParam, idempotencyHeader],
        responses: { '201': { description: 'Resolution issued' }, ...commonResponses },
      },
    },
    '/admin/disputes/{id}/conditions/force-unlock': { post: { tags: ['Admin'], summary: 'Force-unlock all locked conditions', security: [{ bearerAuth: [] }], parameters: [disputeIdParam], responses: { '200': { description: 'Unlocked' }, ...commonResponses } } },
    '/admin/disputes/{id}/export': { get: { tags: ['Admin'], summary: 'Export the case file (JSON)', security: [{ bearerAuth: [] }], parameters: [disputeIdParam], responses: { '200': { description: 'Case file' }, ...commonResponses } } },
    '/admin/config': {
      get: { tags: ['Admin'], summary: 'Config registry with current values', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Registry' }, ...commonResponses } },
      patch: { tags: ['Admin'], summary: 'Update config values', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Applied' }, ...commonResponses } },
    },
    '/admin/audit': { get: { tags: ['Admin'], summary: 'Audit trail query', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Audit events' }, ...commonResponses } } },

    '/sandbox/keys': {
      get: { tags: ['Sandbox'], summary: 'List your API keys', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Keys' }, ...commonResponses } },
      post: { tags: ['Sandbox'], summary: 'Issue a sandbox API key', security: [{ bearerAuth: [] }], responses: { '201': { description: 'Key issued (shown once)' }, ...commonResponses } },
    },
    '/sandbox/keys/{keyId}/webhooks': {
      post: { tags: ['Sandbox'], summary: 'Register a webhook endpoint', security: [{ bearerAuth: [] }], parameters: [{ name: 'keyId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }], responses: { '201': { description: 'Subscription created' }, ...commonResponses } },
    },
    '/sandbox/traffic': { get: { tags: ['Sandbox'], summary: 'Live API and webhook traffic', security: [{ bearerAuth: [] }], responses: { '200': { description: 'Traffic' }, ...commonResponses } } },
    '/sandbox/v1/transactions': {
      post: { tags: ['Sandbox'], summary: 'Create a sandbox transaction and its parties', security: [{ apiKeyAuth: [] }], responses: { '201': { description: 'Transaction created' }, ...commonResponses } },
    },
    '/sandbox/v1/disputes': {
      post: { tags: ['Sandbox'], summary: 'Open a dispute from an external transaction', security: [{ apiKeyAuth: [] }], responses: { '201': json('Dispute'), ...commonResponses } },
      get: { tags: ['Sandbox'], summary: 'List disputes created with this key', security: [{ apiKeyAuth: [] }], responses: { '200': { description: 'Disputes' }, ...commonResponses } },
    },
    '/sandbox/v1/disputes/{id}': {
      get: { tags: ['Sandbox'], summary: 'Fetch a dispute', security: [{ apiKeyAuth: [] }], parameters: [disputeIdParam], responses: { '200': json('Dispute'), ...commonResponses } },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      cookieAuth: { type: 'apiKey', in: 'cookie', name: 'tp_session' },
      apiKeyAuth: { type: 'apiKey', in: 'header', name: 'x-api-key' },
    },
    schemas: {
      ErrorEnvelope: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { type: 'string', enum: Object.keys(ERROR_CODES) },
              message: { type: 'string' },
              details: {},
              requestId: { type: 'string' },
            },
          },
        },
      },
      Session: {
        type: 'object',
        properties: {
          accessToken: { type: 'string' },
          refreshToken: { type: 'string' },
          user: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              name: { type: 'string' },
              email: { type: 'string' },
              role: { type: 'string' },
            },
          },
        },
      },
      Wallet: {
        type: 'object',
        properties: {
          balance: { type: 'integer' },
          locked: { type: 'integer', description: 'Immobilised by escrow or liens' },
          available: { type: 'integer' },
          entries: { type: 'array', items: { type: 'object' } },
        },
      },
      Condition: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          ownerRole: { type: 'string', enum: ['buyer', 'seller'] },
          task: { type: 'string' },
          hours: { type: 'integer' },
          deadline: { type: 'string', format: 'date-time', nullable: true },
          status: {
            type: 'string',
            enum: ['pending', 'pending_prereq', 'submitted', 'rejected', 'admin_review', 'verified', 'waived', 'void', 'cancelled'],
          },
          trackType: { type: 'string', nullable: true },
          dependsOnId: { type: 'string', format: 'uuid', nullable: true },
          rejectionCount: { type: 'integer' },
        },
      },
      Dispute: {
        type: 'object',
        description: 'Dispute serialized for one viewer; `capabilities` is the authoritative permission surface.',
        properties: {
          id: { type: 'string', format: 'uuid' },
          ref: { type: 'string' },
          version: { type: 'integer' },
          status: { type: 'string', enum: ['active', 'pending', 'accepted', 'resolved', 'closed', 'rejected'] },
          tier: { type: 'integer', enum: [1, 2, 3] },
          amountNgn: { type: 'integer' },
          reason: { type: 'string' },
          viewerRole: { type: 'string', enum: ['buyer', 'seller', 'admin'] },
          escrowHeld: { type: 'boolean' },
          tierExpiry: { type: 'string', format: 'date-time', nullable: true },
          conditions: { type: 'array', items: { $ref: '#/components/schemas/Condition' } },
          capabilities: { type: 'object', additionalProperties: { type: 'boolean' } },
        },
      },
      DisputePage: {
        type: 'object',
        properties: {
          data: { type: 'array', items: { $ref: '#/components/schemas/Dispute' } },
          page: { type: 'integer' },
          pageSize: { type: 'integer' },
          total: { type: 'integer' },
          totalPages: { type: 'integer' },
        },
      },
    },
  },
  'x-webhooks': {
    events: WEBHOOK_EVENTS,
    signature: {
      header: 'x-trustedpayer-signature',
      format: 't=<unix>,v1=<hex>',
      construction: 'HMAC-SHA256 over `${timestamp}.${rawBody}` using the subscription secret',
      tolerance: '300 seconds',
    },
  },
} as const;
