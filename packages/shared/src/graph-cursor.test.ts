import { describe, expect, it } from 'vitest';
import {
  GRAPH_CURSOR_ENDPOINTS,
  GRAPH_CURSOR_VERSION,
  GraphCursorValidationError,
  computeGraphCursorQueryHash,
  decodeGraphCursor,
  encodeGraphCursor,
  hubsCursorKeySchema,
  nodeChildrenCursorKeySchema,
  nodeEdgesCursorKeySchema,
} from './graph-cursor.js';
import { MAX_GRAPH_CURSOR_CHARS } from './graph-query-contracts.js';

const REPO_UPPER = '11111111-1111-4111-8111-1111111111AA';
const REPO_LOWER = '11111111-1111-4111-8111-1111111111aa';
const OTHER_REPO = '99999999-9999-4999-8999-999999999999';
const NODE_ID = '22222222-2222-4222-8222-2222222222bb';
const EDGE_ID = '33333333-3333-4333-8333-3333333333cc';

/**
 * Independently captured & verified pre-change vectors from
 * baseline-runtime-capture.json (HEAD 76bb8f8901584fc773dde67513153ef8e1e4f062).
 */
const HUBS_EXPECTED_HASH = 'd8d1b5e2aff2cb3c1810154ac420ed7ef4ce98744654ce6f157f9cf2fd829a0a';
const HUBS_EXPECTED_CURSOR =
  'eyJ2IjoxLCJlbmRwb2ludCI6Imh1YnMiLCJyZXBvSWQiOiIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExYWEiLCJxdWVyeUhhc2giOiJkOGQxYjVlMmFmZjJjYjNjMTgxMDE1NGFjNDIwZWQ3ZWY0Y2U5ODc0NDY1NGNlNmYxNTdmOWNmMmZkODI5YTBhIiwia2V5Ijp7Imh1YkRlZ3JlZSI6MzEsInJhd0luY29taW5nRWRnZUNvdW50Ijo0MiwiaWQiOiIyMjIyMjIyMi0yMjIyLTQyMjItODIyMi0yMjIyMjIyMjIyYmIifX0';

const CHILDREN_EXPECTED_HASH = 'fc99c078fac81bf51920e57de664d2d43c1a0bbc357dee2cdeebd24df671c086';
const CHILDREN_EXPECTED_CURSOR =
  'eyJ2IjoxLCJlbmRwb2ludCI6Im5vZGVfY2hpbGRyZW4iLCJyZXBvSWQiOiIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExYWEiLCJxdWVyeUhhc2giOiJmYzk5YzA3OGZhYzgxYmY1MTkyMGU1N2RlNjY0ZDJkNDNjMWEwYmJjMzU3ZGVlMmNkZWViZDI0ZGY2NzFjMDg2Iiwia2V5Ijp7ImlkIjoiMjIyMjIyMjItMjIyMi00MjIyLTgyMjItMjIyMjIyMjIyMmJiIn19';

const EDGES_EXPECTED_HASH = '79a431411e64f1a7db831db0ea756103bd874fd6717a22f93a40a71459c3fc9d';
const EDGES_EXPECTED_CURSOR =
  'eyJ2IjoxLCJlbmRwb2ludCI6Im5vZGVfZWRnZXMiLCJyZXBvSWQiOiIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExYWEiLCJxdWVyeUhhc2giOiI3OWE0MzE0MTFlNjRmMWE3ZGI4MzFkYjBlYTc1NjEwM2JkODc0ZmQ2NzE3YTIyZjkzYTQwYTcxNDU5YzNmYzlkIiwia2V5Ijp7ImVkZ2VJZCI6IjMzMzMzMzMzLTMzMzMtNDMzMy04MzMzLTMzMzMzMzMzMzNjYyJ9fQ';

function encodeRawEnvelope(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function expectCursorError(fn: () => unknown, expectedMessage: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err: unknown) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(Error);
  expect(caught).toBeInstanceOf(GraphCursorValidationError);
  if (!(caught instanceof GraphCursorValidationError)) {
    throw new Error('Expected GraphCursorValidationError to be thrown.');
  }
  expect(caught.name).toBe('GraphCursorValidationError');
  expect(caught.code).toBe('INVALID_CURSOR');
  expect(caught.message).toBe(expectedMessage);
}

describe('packages/shared/src/graph-cursor regression vectors', () => {
  it('preserves cursor constants, exact SHA-256 query hashes, and insertion-order independence', () => {
    expect(GRAPH_CURSOR_VERSION).toBe(1);
    expect(GRAPH_CURSOR_ENDPOINTS).toEqual(['node_children', 'node_edges', 'hubs']);
    expect(MAX_GRAPH_CURSOR_CHARS).toBe(512);

    expect(
      computeGraphCursorQueryHash({
        scope: 'callable',
        threshold: 30,
        repoId: REPO_LOWER,
        endpoint: 'hubs',
      }),
    ).toBe(HUBS_EXPECTED_HASH);

    expect(
      computeGraphCursorQueryHash({
        endpoint: 'hubs',
        repoId: REPO_LOWER,
        threshold: 30,
        scope: 'callable',
      }),
    ).toBe(HUBS_EXPECTED_HASH);

    expect(
      computeGraphCursorQueryHash({
        endpoint: 'node_children',
        repoId: REPO_LOWER,
        nodeId: NODE_ID,
        hubThreshold: 30,
      }),
    ).toBe(CHILDREN_EXPECTED_HASH);

    expect(
      computeGraphCursorQueryHash({
        hubThreshold: 30,
        nodeId: NODE_ID,
        repoId: REPO_LOWER,
        endpoint: 'node_children',
      }),
    ).toBe(CHILDREN_EXPECTED_HASH);

    expect(
      computeGraphCursorQueryHash({
        endpoint: 'node_edges',
        repoId: REPO_LOWER,
        nodeId: NODE_ID,
        direction: 'incoming',
        edgeType: 'CALLS',
        peerNodeId: null,
      }),
    ).toBe(EDGES_EXPECTED_HASH);

    expect(
      computeGraphCursorQueryHash({
        peerNodeId: null,
        edgeType: 'CALLS',
        direction: 'incoming',
        nodeId: NODE_ID,
        repoId: REPO_LOWER,
        endpoint: 'node_edges',
      }),
    ).toBe(EDGES_EXPECTED_HASH);
  });

  it('produces exact pre-change base64url cursors, normalizes uppercase repo UUIDs, and round-trips all three endpoints', () => {
    const hubsEncoded = encodeGraphCursor({
      endpoint: 'hubs',
      repoId: REPO_UPPER,
      queryHash: HUBS_EXPECTED_HASH,
      key: { hubDegree: 31, rawIncomingEdgeCount: 42, id: NODE_ID },
    });
    expect(hubsEncoded).toBe(HUBS_EXPECTED_CURSOR);

    expect(
      decodeGraphCursor(
        HUBS_EXPECTED_CURSOR,
        { endpoint: 'hubs', repoId: REPO_UPPER, queryHash: HUBS_EXPECTED_HASH },
        hubsCursorKeySchema,
      ),
    ).toEqual({ hubDegree: 31, rawIncomingEdgeCount: 42, id: NODE_ID });

    expect(
      decodeGraphCursor(
        HUBS_EXPECTED_CURSOR,
        { endpoint: 'hubs', repoId: REPO_LOWER, queryHash: HUBS_EXPECTED_HASH },
        hubsCursorKeySchema,
      ),
    ).toEqual({ hubDegree: 31, rawIncomingEdgeCount: 42, id: NODE_ID });

    const childrenEncoded = encodeGraphCursor({
      endpoint: 'node_children',
      repoId: REPO_UPPER,
      queryHash: CHILDREN_EXPECTED_HASH,
      key: { id: NODE_ID },
    });
    expect(childrenEncoded).toBe(CHILDREN_EXPECTED_CURSOR);
    expect(
      decodeGraphCursor(
        CHILDREN_EXPECTED_CURSOR,
        { endpoint: 'node_children', repoId: REPO_LOWER, queryHash: CHILDREN_EXPECTED_HASH },
        nodeChildrenCursorKeySchema,
      ),
    ).toEqual({ id: NODE_ID });

    const edgesEncoded = encodeGraphCursor({
      endpoint: 'node_edges',
      repoId: REPO_UPPER,
      queryHash: EDGES_EXPECTED_HASH,
      key: { edgeId: EDGE_ID },
    });
    expect(edgesEncoded).toBe(EDGES_EXPECTED_CURSOR);
    expect(
      decodeGraphCursor(
        EDGES_EXPECTED_CURSOR,
        { endpoint: 'node_edges', repoId: REPO_LOWER, queryHash: EDGES_EXPECTED_HASH },
        nodeEdgesCursorKeySchema,
      ),
    ).toEqual({ edgeId: EDGE_ID });
  });

  it('rejects cross-repository, cross-endpoint, and changed-filter replays with exact typed errors', () => {
    const mismatchMsg =
      'Pagination cursor does not match repository, endpoint, or query parameters.';

    expectCursorError(
      () =>
        decodeGraphCursor(
          HUBS_EXPECTED_CURSOR,
          { endpoint: 'hubs', repoId: OTHER_REPO, queryHash: HUBS_EXPECTED_HASH },
          hubsCursorKeySchema,
        ),
      mismatchMsg,
    );

    expectCursorError(
      () =>
        decodeGraphCursor(
          HUBS_EXPECTED_CURSOR,
          { endpoint: 'node_edges', repoId: REPO_LOWER, queryHash: HUBS_EXPECTED_HASH },
          nodeEdgesCursorKeySchema,
        ),
      mismatchMsg,
    );

    const changedThresholdHash = computeGraphCursorQueryHash({
      endpoint: 'hubs',
      repoId: REPO_LOWER,
      scope: 'callable',
      threshold: 31,
    });
    expect(changedThresholdHash).not.toBe(HUBS_EXPECTED_HASH);

    expectCursorError(
      () =>
        decodeGraphCursor(
          HUBS_EXPECTED_CURSOR,
          { endpoint: 'hubs', repoId: REPO_LOWER, queryHash: changedThresholdHash },
          hubsCursorKeySchema,
        ),
      mismatchMsg,
    );
  });

  it('rejects invalid repoIds, invalid cursor versions, malformed envelopes, oversized inputs, and invalid key bounds', () => {
    expectCursorError(
      () =>
        encodeGraphCursor({
          endpoint: 'hubs',
          repoId: 'not-a-uuid',
          queryHash: HUBS_EXPECTED_HASH,
          key: { hubDegree: 31, rawIncomingEdgeCount: 42, id: NODE_ID },
        }),
      'Cursor repoId must be a valid UUID.',
    );

    expectCursorError(
      () =>
        encodeGraphCursor({
          endpoint: 'hubs',
          repoId: REPO_LOWER,
          queryHash: 'a'.repeat(500),
          key: { hubDegree: 31, rawIncomingEdgeCount: 42, id: NODE_ID },
        }),
      'Encoded pagination cursor exceeds maximum byte bound.',
    );

    expectCursorError(
      () =>
        decodeGraphCursor(
          HUBS_EXPECTED_CURSOR,
          { endpoint: 'hubs', repoId: 'not-a-uuid', queryHash: HUBS_EXPECTED_HASH },
          hubsCursorKeySchema,
        ),
      'Expected repoId must be a valid UUID.',
    );

    for (const malformed of [
      '',
      'bad+base64/',
      'has=padding',
      'a'.repeat(MAX_GRAPH_CURSOR_CHARS + 1),
    ]) {
      expectCursorError(
        () =>
          decodeGraphCursor(
            malformed,
            { endpoint: 'hubs', repoId: REPO_LOWER, queryHash: HUBS_EXPECTED_HASH },
            hubsCursorKeySchema,
          ),
        'Pagination cursor is malformed or exceeds size limit.',
      );
    }

    const invalidJsonCursor = Buffer.from('{not-json', 'utf8').toString('base64url');
    expectCursorError(
      () =>
        decodeGraphCursor(
          invalidJsonCursor,
          { endpoint: 'hubs', repoId: REPO_LOWER, queryHash: HUBS_EXPECTED_HASH },
          hubsCursorKeySchema,
        ),
      'Pagination cursor could not be decoded.',
    );

    const invalidEnvelopes: readonly unknown[] = [
      {
        v: 0,
        endpoint: 'hubs',
        repoId: REPO_LOWER,
        queryHash: HUBS_EXPECTED_HASH,
        key: { hubDegree: 31, rawIncomingEdgeCount: 42, id: NODE_ID },
      },
      {
        v: 2,
        endpoint: 'hubs',
        repoId: REPO_LOWER,
        queryHash: HUBS_EXPECTED_HASH,
        key: { hubDegree: 31, rawIncomingEdgeCount: 42, id: NODE_ID },
      },
      {
        v: '1',
        endpoint: 'hubs',
        repoId: REPO_LOWER,
        queryHash: HUBS_EXPECTED_HASH,
        key: { hubDegree: 31, rawIncomingEdgeCount: 42, id: NODE_ID },
      },
      {
        v: 1,
        endpoint: 'hubs',
        repoId: REPO_UPPER,
        queryHash: HUBS_EXPECTED_HASH,
        key: { hubDegree: 31, rawIncomingEdgeCount: 42, id: NODE_ID },
      },
      {
        v: 1,
        endpoint: 'hubs',
        repoId: REPO_LOWER,
        queryHash: 'not-a-sha256',
        key: { hubDegree: 31, rawIncomingEdgeCount: 42, id: NODE_ID },
      },
      {
        v: 1,
        endpoint: 'hubs',
        repoId: REPO_LOWER,
        queryHash: HUBS_EXPECTED_HASH,
        key: { hubDegree: 31, rawIncomingEdgeCount: 42, id: NODE_ID },
        extraField: true,
      },
    ];

    for (const badEnvelope of invalidEnvelopes) {
      expectCursorError(
        () =>
          decodeGraphCursor(
            encodeRawEnvelope(badEnvelope),
            { endpoint: 'hubs', repoId: REPO_LOWER, queryHash: HUBS_EXPECTED_HASH },
            hubsCursorKeySchema,
          ),
        'Pagination cursor envelope is invalid.',
      );
    }

    const invalidHubKeys: readonly unknown[] = [
      { hubDegree: 0, rawIncomingEdgeCount: 42, id: NODE_ID },
      { hubDegree: -5, rawIncomingEdgeCount: 42, id: NODE_ID },
      { hubDegree: 31.5, rawIncomingEdgeCount: 42, id: NODE_ID },
      { hubDegree: Number.MAX_SAFE_INTEGER + 1, rawIncomingEdgeCount: 42, id: NODE_ID },
      { hubDegree: 31, rawIncomingEdgeCount: -1, id: NODE_ID },
      { hubDegree: 31, rawIncomingEdgeCount: 2.5, id: NODE_ID },
      { hubDegree: 31, rawIncomingEdgeCount: Number.MAX_SAFE_INTEGER + 1, id: NODE_ID },
      { hubDegree: 31, rawIncomingEdgeCount: 42, id: NODE_ID.toUpperCase() },
      { hubDegree: 31, rawIncomingEdgeCount: 42, id: NODE_ID, unexpected: 1 },
    ];

    for (const badKey of invalidHubKeys) {
      const forgedCursor = encodeRawEnvelope({
        v: 1,
        endpoint: 'hubs',
        repoId: REPO_LOWER,
        queryHash: HUBS_EXPECTED_HASH,
        key: badKey,
      });
      expectCursorError(
        () =>
          decodeGraphCursor(
            forgedCursor,
            { endpoint: 'hubs', repoId: REPO_LOWER, queryHash: HUBS_EXPECTED_HASH },
            hubsCursorKeySchema,
          ),
        'Pagination cursor key is invalid.',
      );
    }

    expectCursorError(
      () =>
        decodeGraphCursor(
          encodeRawEnvelope({
            v: 1,
            endpoint: 'node_children',
            repoId: REPO_LOWER,
            queryHash: CHILDREN_EXPECTED_HASH,
            key: { id: NODE_ID, extra: true },
          }),
          { endpoint: 'node_children', repoId: REPO_LOWER, queryHash: CHILDREN_EXPECTED_HASH },
          nodeChildrenCursorKeySchema,
        ),
      'Pagination cursor key is invalid.',
    );

    expectCursorError(
      () =>
        decodeGraphCursor(
          encodeRawEnvelope({
            v: 1,
            endpoint: 'node_edges',
            repoId: REPO_LOWER,
            queryHash: EDGES_EXPECTED_HASH,
            key: { edgeId: EDGE_ID.toUpperCase() },
          }),
          { endpoint: 'node_edges', repoId: REPO_LOWER, queryHash: EDGES_EXPECTED_HASH },
          nodeEdgesCursorKeySchema,
        ),
      'Pagination cursor key is invalid.',
    );
  });
});
