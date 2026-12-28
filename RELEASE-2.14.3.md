# LinkVision 2.14.3

## Network Discovery and SNMP

- Added staged LLDP/CDP discovery, neighbor review, port reconciliation and selective topology import.
- Expanded SNMP v2c/v3 monitoring, interface inventory, TX/RX utilization, events and per-device settings.
- Improved discovery history, protocol diagnostics, credential handling and physical link capacity presets.
- Preserved interface identities and manual link settings during reconciliation.

## Map editing and layout

- Added Smart Alignment Guides with magnetic snapping, equal spacing, grid support and multi-selection.
- Added Smart Layout for full maps and selections, incremental placement and fCoSE, ELK Stress, CiSE and CoSE library modes.
- Added obstacle-aware orthogonal link routing, including a routing-only mode that keeps device positions fixed.
- Added preview, undo and redo for layout and routes. Preserved manual bends and existing automatic routes when routing is disabled.
- Improved group spacing, link port display names, label collision handling and compact SNMP cards.

## Rendering and interface

- Synchronized device and link label scaling with the map viewport and deferred expensive updates during zoom.
- Reduced canvas invalidation on traffic updates and reused label elements.
- Fixed long caption overflow, guide layering, login redirects and Russian/English interface messages.

## Upgrade

Back up the database, .env and uploaded assets before upgrading. Stop the service, update dependencies and run `manage.py migrate` before starting it. See README.md for the Linux procedure. Keep the existing encryption key for SNMP credentials.

## Validation

The development release passed 110 JavaScript tests, 175 selected Python tests with one skipped, 10 SQLite migration tests and 47 Edge interface checks. Synthetic rendering checks covered up to 1,000 devices. Linux hardware acceptance and production database upgrade rehearsal remain deployment-specific checks.
