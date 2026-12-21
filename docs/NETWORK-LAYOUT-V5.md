# Network Layout V5 — experimental checkpoint

This is a reproducible research implementation, not a declaration that the
Visual Quality First acceptance criteria are complete. Review
`artifacts/v5/REPORT-RU.md` before applying it outside a test checkout.

## Architecture

Discovery and Smart Layout continue to share `generateCandidates()` through
the existing Web Worker. Input adapters, physical link identity, user groups
and persistence remain in their existing modules. No second layout engine is
introduced.

1. Canonicalization rejects duplicate link IDs and missing physical endpoints.
   Distinct parallel links remain distinct. Synthetic collapsed editor proxies
   may refer to groups, but are excluded from the physical normalized graph.
2. Existing bridge, articulation, biconnected, core and role analyses feed local
   layout. Short pendant trees attached to a singleton transit gateway are
   absorbed into its temporary region. Cycles and multiple exit vertices are
   preserved. These regions are never saved as user groups or device roles.
3. Existing engineering templates, ELK and fCoSE generate local geometry.
4. The existing backbone placement now also searches free region locations
   and collision-free swaps, using real region sizes and external port offsets.
   Whole regions move by translation. Recognized protected structures, fixed
   objects and bounds retain their existing restrictions.
5. Search compares foreign-region obstructions, crossings, then the existing
   geometric cost. A deterministic operation budget depends on edge-pair count;
   at most 32 objects and two passes are searched. It does not stop at a
   machine-dependent wall-clock threshold.
6. Packing can use the complete asymmetric card footprint. Group envelopes
   include cards; local crossing refinement cannot move a device into another
   device's card. Validation records collision identities rather than counts.
   Temporary coincident zero-state positions cannot grandfather new overlaps.
7. Full-layout ranking first removes Pareto-dominated candidates, then gates
   device obstructions, label obstructions, foreign groups and crossings. Zero
   obstructions are protected exactly when attainable. Nonzero obstruction
   gates permit a 35% tradeoff; crossing gates permit 10%, with small count
   floors. The existing quality score or prepared gain breaks ties. The original
   is comparison-only in an unrestricted full calculation. Preserve, partial
   and incremental policies remain separate.
8. Existing safe compact packing starts from the gated engineering candidate.
   The final ranking includes an accepted compact candidate.

## Fit and persistence

`fitMapContent()` lowers the viewport's minimum zoom only as far as the actual
content requires. It does not change pixel ratio, Canvas resolution, artwork,
LOD or font quality. Restoring a viewport or Saved View supports this same
lower zoom. Discovery no longer replaces a large overview with an artificial
75% focus on a high-degree device; the imported map initially fits its content.

## Verification and reproduction

Use the scripts declared in `package.json`:

```text
npm run test:js
npm run test:map-export
npm run test:link-editing
npm run build
npm run test:frontend
python -m pytest tests/test_network_discovery.py tests/test_snmp_discovery.py tests/test_snmp_topology.py -q
```

Additional reproducible comparisons:

```text
node scripts/benchmark_layout_v5.mjs OUT BASELINE_CANDIDATES_JS ANONYMIZED_FIXTURE...
node scripts/benchmark_layout_scaling.mjs OUT BASELINE_CANDIDATES_JS 60000
node scripts/test_network_discovery_browser.mjs EDGE_EXE OUT PYTHON_EXE --fixture=ANONYMIZED_FIXTURE --editor-only
node scripts/test_smart_layout_browser.mjs FIREFOX_EXE OUT COMPARISON_JSON static/js/dist/layout-worker.min.js
```

`benchmark_layout_scaling.mjs` uses one isolated Worker per version and case,
records heap before/after (not peak memory), and reports timeouts explicitly.
All layout comparisons use seed 42. Keep confidential exports outside the
repository; comparison scripts accept anonymized layout fixtures. The 146-node
fixture is derived from the new supplied export, not the older 132-node file.

The browser lab uses its own SQLite database and simulated observations. It
does not scan equipment. It now reproduces existing shapes, preserves their
geometry and checks exported groups including empty groups. Portal targets
refer to a synthetic lab map. The application's existing API hides groups
without devices; that display policy is unchanged.

## Open acceptance issues

- The complete PSO case with its portal has fewer device/card obstructions and
  smaller area, but more crossings and foreign-group passages than V4.
- The mixed 1000-device case reduces sampled crossings while increasing
  device obstructions. This is an unresolved quality regression.
- Dense-graph crossing measurements are deterministic samples, not exhaustive
  crossing counts. Coordinate, hierarchy and object-collision validation is
  separate and uses the complete geometry.
- Diagram quality still falls short of a consistently engineer-drawn result.
  Preserved portal coordinates can dominate the overall Fit extent.
- Firefox exercises the Worker and editor interactions; real HTTP persistence
  and reopen scenarios were run in Edge. A complete Firefox persistence matrix,
  all modes on a separately identified manually drawn map, detailed peak-memory
  and responsiveness measurements remain open.

Do not push, deploy or call this a final V5 release based on passing unit tests.
