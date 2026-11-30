import {
  riskReportRequestBodySchema,
  riskReportRequestParamsSchema,
  riskReportResponseSchema,
  type RiskReportResponse,
} from '@archon/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppApiError } from '../errors.js';
import {
  DEFAULT_RISK_REPORT_RATE_LIMIT_MAX,
  DEFAULT_RISK_REPORT_RATE_LIMIT_WINDOW_MS,
  MAX_RISK_REPORT_RATE_LIMIT_MAX,
  MAX_RISK_REPORT_RATE_LIMIT_WINDOW_MS,
  RISK_REPORT_ROUTE_PATH,
  buildRiskReportRateLimitError,
} from '../rate-limit.js';
import {
  RiskReportCancelledError,
  type GenerateRiskReportInput,
  type RiskReportService,
} from '../services/risk-report-service.js';

export const RISK_REPORT_BODY_LIMIT_BYTES = 4096 as const;

export type RiskReportRouteService = Pick<RiskReportService, 'generateRiskReport'>;

export interface RiskReportRouteOptions {
  readonly riskReportService?: RiskReportRouteService;
  readonly rateLimitMax?: number;
  readonly rateLimitWindowMs?: number;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isEmptyQueryObject(rawQuery: unknown): boolean {
  if (rawQuery === undefined) {
    return true;
  }
  if (!isPlainRecord(rawQuery)) {
    return false;
  }
  return Reflect.ownKeys(rawQuery).length === 0;
}

function createValidationError(): AppApiError {
  return new AppApiError({
    code: 'VALIDATION_ERROR',
    statusCode: 400,
    message: 'Invalid risk-report request parameters.',
  });
}

function createInternalError(): AppApiError {
  return new AppApiError({
    code: 'INTERNAL_ERROR',
    statusCode: 500,
    message: 'An unexpected internal error occurred.',
  });
}

/**
 * Checks whether the HTTP transport is confirmed prematurely disconnected.
 * Deliberately does NOT treat `request.raw.destroyed` after `request.raw.complete === true`
 * as a disconnect, because Node.js closes completed IncomingMessage streams while healthy
 * HTTP responses remain pending.
 */
function validatePositiveSafeIntOption(
  name: string,
  raw: number | undefined,
  defaultValue: number,
  max: number,
): number {
  const value = raw ?? defaultValue;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError(`${name} must be an integer between 1 and ${String(max)}.`);
  }
  return value;
}

function isTransportDisconnected(request: FastifyRequest, reply: FastifyReply): boolean {
  if (reply.raw.writableFinished) {
    return false;
  }
  if (!request.raw.complete && (request.raw.destroyed || request.raw.closed)) {
    return true;
  }
  if (reply.raw.destroyed || reply.raw.closed) {
    return true;
  }
  if (reply.raw.socket?.destroyed === true) {
    return true;
  }
  return false;
}

function matchesRequestedResponseIdentity(
  response: RiskReportResponse,
  expected: {
    readonly repoId: string;
    readonly nodeId: string;
    readonly maxDepth: number;
    readonly explicitHubThreshold: number | undefined;
  },
): boolean {
  if (
    response.deterministic.repository.repoId !== expected.repoId ||
    response.deterministic.target.repoId !== expected.repoId ||
    response.deterministic.target.id !== expected.nodeId ||
    response.deterministic.blastRadius.params.maxDepth !== expected.maxDepth
  ) {
    return false;
  }
  if (
    expected.explicitHubThreshold !== undefined &&
    response.deterministic.blastRadius.params.hubThreshold !== expected.explicitHubThreshold
  ) {
    return false;
  }
  return true;
}

/**
 * Registers the public `POST /api/v1/repos/:repoId/nodes/:nodeId/risk-report` HTTP boundary.
 *
 * - Runs a route-local `onRequest` hook setting `Cache-Control: no-store` before the plugin-
 *   appended `onRequest` IP rate-limit hook (`max: 10`, `timeWindow: 3_600_000`, `skipOnError: false`).
 * - Rejects non-JSON `Content-Type` headers (including Fastify's default `text/plain`) in
 *   `preParsing` with `415 UNSUPPORTED_MEDIA_TYPE`.
 * - Enforces explicit `safeParse` validation for params, empty query, and strict JSON body
 *   so arbitrary unknown user keys are never echoed in error responses.
 * - Tracks real premature client disconnect via response-side close and incomplete-request
 *   abort listeners, awaiting full service settlement before returning (never abandoning
 *   service-owned admission leases).
 */
export function registerRiskReportRoute(
  app: FastifyInstance,
  options: RiskReportRouteOptions,
): void {
  const rateLimitMax = validatePositiveSafeIntOption(
    'riskReportRateLimitMax',
    options.rateLimitMax,
    DEFAULT_RISK_REPORT_RATE_LIMIT_MAX,
    MAX_RISK_REPORT_RATE_LIMIT_MAX,
  );
  const rateLimitWindowMs = validatePositiveSafeIntOption(
    'riskReportRateLimitWindowMs',
    options.rateLimitWindowMs,
    DEFAULT_RISK_REPORT_RATE_LIMIT_WINDOW_MS,
    MAX_RISK_REPORT_RATE_LIMIT_WINDOW_MS,
  );

  app.post(
    RISK_REPORT_ROUTE_PATH,
    {
      bodyLimit: RISK_REPORT_BODY_LIMIT_BYTES,
      config: {
        rateLimit: {
          max: rateLimitMax,
          timeWindow: rateLimitWindowMs,
          hook: 'onRequest',
          skipOnError: false,
          keyGenerator: (request) => request.ip,
          errorResponseBuilder: (_request, context) => buildRiskReportRateLimitError(context),
        },
      },
      onRequest: (_request, reply) => {
        reply.header('Cache-Control', 'no-store');
        return Promise.resolve();
      },
      preParsing: (request, _reply, payload) => {
        const rawContentType = request.headers['content-type'];
        if (rawContentType !== undefined) {
          const mediaType = rawContentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
          if (mediaType !== 'application/json') {
            return Promise.reject(
              new AppApiError({
                code: 'UNSUPPORTED_MEDIA_TYPE',
                statusCode: 415,
                message: 'Content-Type must be application/json.',
              }),
            );
          }
        }
        return Promise.resolve(payload);
      },
    },
    async (request, reply) => {
      // Do not validate or invoke service if client already disconnected before handler entry
      if (isTransportDisconnected(request, reply)) {
        if (!reply.sent) {
          reply.hijack();
        }
        return;
      }

      // 1. Explicit strict validation without forwarding raw Zod issue arrays or user keys
      if (!isEmptyQueryObject(request.query)) {
        throw createValidationError();
      }
      const paramsCheck = riskReportRequestParamsSchema.safeParse(request.params);
      const bodyCheck = riskReportRequestBodySchema.safeParse(request.body);
      if (!paramsCheck.success || !bodyCheck.success) {
        throw createValidationError();
      }

      const normalizedRepoId = paramsCheck.data.repoId;
      const normalizedNodeId = paramsCheck.data.nodeId;
      const resolvedMaxDepth = bodyCheck.data.maxDepth;
      const explicitHubThreshold = bodyCheck.data.hubThreshold;

      // 2. Deterministic 503 when service dependency is not wired into buildApp
      const riskReportService = options.riskReportService;
      if (riskReportService === undefined) {
        throw new AppApiError({
          code: 'SERVICE_UNAVAILABLE',
          statusCode: 503,
          message: 'AI risk-report endpoint is not configured.',
        });
      }

      // 3. Request-scoped disconnect cancellation (awaits full service settlement; no Promise.race)
      const abortController = new AbortController();
      const disconnectState = { confirmed: false };

      const markDisconnected = (): void => {
        disconnectState.confirmed = true;
        if (!abortController.signal.aborted) {
          abortController.abort();
        }
      };

      const hasDisconnected = (): boolean =>
        disconnectState.confirmed || isTransportDisconnected(request, reply);

      const onRequestClose = (): void => {
        if (!request.raw.complete && !reply.raw.writableFinished) {
          markDisconnected();
        }
      };

      const onReplyClose = (): void => {
        if (!reply.raw.writableFinished) {
          markDisconnected();
        }
      };

      request.raw.on('close', onRequestClose);
      reply.raw.on('close', onReplyClose);

      let rawResponse: unknown;
      try {
        if (hasDisconnected()) {
          markDisconnected();
          if (!reply.sent) {
            reply.hijack();
          }
          return;
        }

        const serviceInput: GenerateRiskReportInput = {
          repoId: normalizedRepoId,
          nodeId: normalizedNodeId,
          maxDepth: resolvedMaxDepth,
          ...(explicitHubThreshold !== undefined ? { hubThreshold: explicitHubThreshold } : {}),
          signal: abortController.signal,
        };

        rawResponse = await riskReportService.generateRiskReport(serviceInput);
      } catch (err: unknown) {
        if (hasDisconnected()) {
          if (!reply.sent) {
            reply.hijack();
          }
          return;
        }
        if (err instanceof RiskReportCancelledError) {
          throw new AppApiError({
            code: 'SERVICE_UNAVAILABLE',
            statusCode: 503,
            retryAfterSec: 1,
            message: 'AI risk-report request was cancelled.',
          });
        }
        if (err instanceof AppApiError) {
          throw err;
        }
        request.log.error(
          { route: RISK_REPORT_ROUTE_PATH, errorCategory: 'unexpected_service_error' },
          'Unexpected risk-report service failure',
        );
        throw createInternalError();
      } finally {
        request.raw.off('close', onRequestClose);
        reply.raw.off('close', onReplyClose);
      }

      if (hasDisconnected()) {
        if (!reply.sent) {
          reply.hijack();
        }
        return;
      }

      // 4. Validate complete returned public response & verify identity/parameter parity.
      //    Keep exception catching strictly around untrusted object access/parsing so any
      //    thrown value (including a forged AppApiError from a getter/proxy) becomes a fixed 500.
      let responseCheck: ReturnType<typeof riskReportResponseSchema.safeParse>;
      try {
        responseCheck = riskReportResponseSchema.safeParse(rawResponse);
      } catch {
        request.log.error(
          { route: RISK_REPORT_ROUTE_PATH, errorCategory: 'response_validation_exception' },
          'Unexpected exception while validating risk-report service response',
        );
        throw createInternalError();
      }

      if (!responseCheck.success) {
        request.log.error(
          { route: RISK_REPORT_ROUTE_PATH, errorCategory: 'invalid_service_response' },
          'Risk-report service returned a response failing public schema validation',
        );
        throw createInternalError();
      }

      const validatedResponse: RiskReportResponse = responseCheck.data;

      let identityMatches: boolean;
      try {
        identityMatches = matchesRequestedResponseIdentity(validatedResponse, {
          repoId: normalizedRepoId,
          nodeId: normalizedNodeId,
          maxDepth: resolvedMaxDepth,
          explicitHubThreshold,
        });
      } catch {
        request.log.error(
          { route: RISK_REPORT_ROUTE_PATH, errorCategory: 'response_validation_exception' },
          'Unexpected exception while checking risk-report response identity',
        );
        throw createInternalError();
      }

      if (!identityMatches) {
        request.log.error(
          { route: RISK_REPORT_ROUTE_PATH, errorCategory: 'response_identity_mismatch' },
          'Risk-report service response identity or parameters did not match request',
        );
        throw createInternalError();
      }

      if (hasDisconnected()) {
        if (!reply.sent) {
          reply.hijack();
        }
        return;
      }

      return reply.code(200).send(validatedResponse);
    },
  );
}
