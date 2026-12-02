import { ApiClientError } from '@/lib/api/client';

/** Recovery advice only. Transport, cooldown enforcement and retry policy stay in the API client. */
export function graphRecoveryGuidance(error: unknown, target: 'graph' | 'node'): string {
  if (!(error instanceof ApiClientError)) {
    return 'Retry explicitly if the problem persists after checking the API connection.';
  }
  const detail = error.detail;
  if (detail.kind === 'cooldown' || (detail.kind === 'http' && detail.retryGuidance !== null)) {
    return 'Respect the full server cooldown before attempting another graph or node read. No automatic retry is scheduled.';
  }
  if (detail.kind === 'network' || detail.kind === 'timeout') {
    return 'Check the API connection and retry explicitly when the service is available.';
  }
  if (detail.kind === 'protocol') {
    return 'The response could not be verified. Retry explicitly later; if this persists, check the API and frontend versions.';
  }
  if (detail.kind === 'http') {
    switch (detail.code) {
      case 'REPO_EXPIRED':
      case 'LEGACY_GRAPH_UNAVAILABLE':
      case 'REPO_INGESTION_FAILED':
      case 'REPO_SUPERSEDED':
      case 'REPO_NOT_FOUND':
        return 'Return home to explicitly submit the repository again if needed. Refreshing does not start a new analysis.';
      case 'GRAPH_NOT_READY':
        return 'Check the associated analysis job if you have its link. Refresh only when analysis may be ready.';
      case 'GRAPH_SCOPE_REQUIRED':
      case 'GRAPH_BUDGET_EXCEEDED':
      case 'GRAPH_RESPONSE_TOO_LARGE':
      case 'INVALID_SCOPE_NODE':
        return target === 'graph'
          ? 'Choose a coarser projection or narrower scope using graph navigation.'
          : 'Return to the graph and select a different node or a narrower view.';
      case 'INVALID_CURSOR':
        return target === 'node'
          ? 'Use Restart inspection to return to the first children page.'
          : 'Refresh the graph to verify the current view.';
      case 'NODE_NOT_FOUND':
        return 'Refresh the graph before selecting a node again.';
      case 'GRAPH_DATA_INTEGRITY_ERROR':
        return 'The stored graph needs investigation. Do not rely on unverified graph data.';
      default:
        break;
    }
  }
  return 'Retry explicitly when appropriate. No automatic retry is scheduled.';
}
