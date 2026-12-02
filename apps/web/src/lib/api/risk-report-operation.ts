import type { RiskReportResponse } from '@archon/shared/browser';
import type { ApiClient, GenerateRiskReportOptions } from '@/lib/api/client';
import type { RiskReportOptions } from '@/lib/api/risk-report-contracts';

export class RiskReportOperationBusyError extends Error {
  constructor() {
    super('A risk-report request is already pending in this browser session.');
    this.name = 'RiskReportOperationBusyError';
  }
}

export interface RiskReportOperation {
  isPending(): boolean;
  run(
    repoId: string,
    nodeId: string,
    body?: RiskReportOptions,
    options?: GenerateRiskReportOptions,
  ): Promise<RiskReportResponse>;
}

/**
 * One explicit POST at a time per mounted API session. No queue, retry, polling,
 * result caching or backend cancellation guarantee. A locally settled cancellation
 * can still have an uncertain server outcome; the caller must communicate that.
 */
export function createRiskReportOperation(
  client: Pick<ApiClient, 'generateRiskReport'>,
): RiskReportOperation {
  let pending = false;
  return {
    isPending: () => pending,
    async run(repoId, nodeId, body, options) {
      if (pending) throw new RiskReportOperationBusyError();
      pending = true;
      try {
        return await client.generateRiskReport(repoId, nodeId, body, options);
      } finally {
        pending = false;
      }
    },
  };
}
