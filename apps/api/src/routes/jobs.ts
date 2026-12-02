import { getJobParamsSchema, getJobResponseSchema } from '@archon/shared';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { IngestionService } from '../services/ingestion-service.js';

export interface JobsRouteOptions {
  readonly ingestionService: IngestionService;
}

export function registerJobsRoute(app: FastifyInstance, options: JobsRouteOptions): void {
  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  typedApp.get(
    '/api/v1/jobs/:jobId',
    {
      schema: {
        params: getJobParamsSchema,
        response: {
          200: getJobResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const jobStatus = await options.ingestionService.getJobStatus(request.params.jobId);
      return reply.code(200).send(jobStatus);
    },
  );
}
