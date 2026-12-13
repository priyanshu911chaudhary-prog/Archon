# User guide

This guide describes the final locally validated interface for Archon. Screenshots are authentic production Chromium captures from controlled synthetic API fixtures, not live GitHub or Gemini demonstrations. Real repositories can have different graph sizes, source evidence, results and provider outcomes.

## 1. Submit a repository

Open the landing page and enter a supported public JavaScript/TypeScript GitHub repository URL. Select the submit action. Archon resolves a commit and schedules analysis or reuses an eligible existing snapshot. The default limits are 500 supported files and 50 MiB; configured limits and source-level constraints still apply.

[View the landing page capture](screenshots/landing-desktop.png).

The job page reports the last confirmed lifecycle and progress from the server. Wait until the graph is ready; do not interpret progress as a completion-time estimate. A failed or superseded job is distinct from a successful empty graph. Open the architecture workspace from the ready action.

[View the ready job capture](screenshots/job-ready-desktop.png).

## 2. Explore the architecture

![Architecture map and contextual investigation controls](screenshots/architecture-desktop.png)

The workspace is centered on the confirmed architecture graph. Choose a folder, file or function projection, use Explore on eligible folders/files to drill into the next scope, and navigate back through visited views. Use the import filter when you want a different graph projection; direction and viewport controls only change presentation.

- **Pan / Zoom / Fit:** move around the current projection and refit the canvas without requesting another graph. Very large fitted graphs can have tiny labels.
- **Structural Explorer:** browse and filter visible nodes locally, including pages of nodes. This is an alternative to navigating the canvas.
- **Select:** choose a node to synchronize primary selection and inspect incoming/outgoing relationships. The graph is read-only; selection does not mutate nodes or edges.
- **Focus viewport controls / Skip graph elements:** keyboard shortcuts into or past the canvas. Escape exits graph navigation; Return to graph controls restores entry focus. Individual graph nodes and edges remain accessible.
- **Map / investigation focus:** narrow views offer focus and return-to-map controls. The workbench can be compact, expanded or hidden without implicitly cancelling pending investigation operations.

The visible projection is not the entire repository or impact set. Use repository Search for discovery outside the current view.

## 3. Inspect source and dependency evidence

Select **Inspect** after selecting a node. Review its identity, type, path, line coordinates, degree, ancestors and children. Stored excerpts and paginated incoming/outgoing dependency evidence can be revealed explicitly. A source excerpt is bounded and may be truncated; it is not necessarily the whole file.

Follow commit-pinned source links where available. A node that is not a direct neighbor can still be transitively related. Do not assume an absent edge means absence of a runtime dependency.

## 4. Analyze change impact

Open **Impact** for a selected target. Choose depth 1, 2 or 3 and explicitly run the analysis. Direct and transitive counts, affected nodes/files/folders and shortest-hop categories summarize the bounded structural result. A callable target follows reverse calls; file/folder results conservatively include file-wide structural propagation.

[View the expanded impact workspace](screenshots/impact-desktop.png).

Open **Hubs** to explicitly load dependency hubs. Interpret the threshold as strictly greater than the configured distinct-dependent count (default 30), not the number of raw edge rows. File-rollup hubs and callable hubs have different degree meanings. The canvas overlay displays impact or hubs, not both at the same time. Hiding the workbench does not erase an active investigation; use the explicit controls to close or reset it.

## 5. Find code with Search and Index

Open **Search and Index**, then **Open repository search**. Enter a query and choose a retrieval mode.

| Mode     | Use it for                                | Provider dependency                                                            |
| -------- | ----------------------------------------- | ------------------------------------------------------------------------------ |
| Keyword  | Identifiers and textual matches.          | None.                                                                          |
| Semantic | Natural-language intent and similar code. | Compatible embedding index and enabled provider.                               |
| Hybrid   | Combining keyword and semantic ranks.     | Compatible index/provider for semantic retrieval; labelled fallback otherwise. |

Select **Search repository** explicitly. The UI requests up to 20 server-ranked results. Requested/actual retrieval mode and nullable keyword/semantic ranks are shown; they are ranks, not confidence percentages.

![Desktop search with the complete ranked result list in the investigation dock](screenshots/search-desktop.png)

To prepare semantic indexing:

1. Configure embeddings server-side and understand the external processing and quota implications before use.
2. Expand **Show index controls** and select **Check index status**.
3. Explicitly activate indexing to process a bounded slice of missing vectors. Repeat only when appropriate. Previously completed batches are preserved.
4. Review indexed/total coverage; partial coverage can omit relevant code. An unavailable index, disabled provider, unsafe query, upstream failure or rate limit can result in explicitly labelled keyword fallback.

Use **Preview** to inspect a result's qualified identity and metadata without changing primary graph selection. On narrow screens, the detail view provides Previous result, Next result and return-to-results navigation. Use **Inspect** to select a visible graph node or open off-view inspection. No additional graph topology is invented. [View the compact mobile ranked list](screenshots/search-mobile.png).

Changing query or mode clears obsolete results; graph refresh invalidates the snapshot. Explicit Search close clears results, index status, errors and off-view inspection while retaining query/mode within the mounted owner. Close is unavailable while an operation is pending. Activity switching does not close or cancel Search. Indexing and paid retrieval never run automatically. If a provider attempt has an uncertain outcome, check status before continuing; follow cooldown guidance instead of repeatedly submitting.

## 6. Generate an AI risk report

Choose a target with a confirmed graph and open **AI Risk**. Choose a supported analysis depth and explicitly generate the report. Risk inference requires configured server credentials/model and may consume provider quota. It sends only bounded, safety-filtered evidence, but filtering is not a guarantee against disclosure of every sensitive value.

| Section  | Interpretation                                                                                                 |
| -------- | -------------------------------------------------------------------------------------------------------------- |
| Overview | Deterministic counts, direct/transitive impact and hop distribution from the graph.                            |
| Advisory | Generated risk label, affected components, explanations and migration suggestions when evidence is sufficient. |
| Evidence | Validated evidence catalog, coverage limitations, source coordinates and links back to cited claims.           |

<img src="screenshots/risk-overview-mobile.png" alt="Mobile Risk Report overview with deterministic facts and section navigation" width="320" />

Review the Advisory separately from deterministic facts. Risk levels are advisory labels, not numeric scores or calibrated confidence. Follow citations to the Evidence section and use backlinks to return. Narrow views expose one section at a time; expanded desktop views retain the report's full hierarchy. [View the mobile evidence section](screenshots/risk-evidence-mobile.png).

Generated, insufficient-evidence and degraded results are distinct. Do not treat a non-generated result as a validated recommendation. Changing the target or confirmed graph invalidates obsolete report state. Explicit cancellation stops the client wait where possible; it cannot guarantee that the server/provider stopped work or that quota was not consumed. There is no automatic client retry or background inference simply because a panel is shown.

## 7. Troubleshooting and interpretation

| Symptom                              | Action                                                                                    |
| ------------------------------------ | ----------------------------------------------------------------------------------------- |
| Job is not ready                     | Review confirmed status and sanitized failure guidance; do not assume an ETA.             |
| Graph scope exceeds budget           | Choose a narrower supported projection.                                                   |
| Labels are tiny                      | Zoom, fit or use the Structural Explorer.                                                 |
| Search index incomplete              | Check coverage; continue a bounded slice explicitly if appropriate.                       |
| Semantic fallback or rate limit      | Read actual mode and reason; use keyword or respect cooldown guidance.                    |
| Report lacks evidence                | Inspect the deterministic facts and source separately; do not invent missing conclusions. |
| Repository expired or snapshot stale | Refresh/revalidate explicitly and investigate the newly confirmed snapshot.               |

For data handling, limitations and configuration, see [Security](security.md), [Architecture](architecture.md) and [Deployment](deployment.md).
