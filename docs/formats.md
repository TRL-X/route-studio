# File formats

[Documentation](README.md) / [Project overview](../README.md)

Route Studio imports FIT, GPX, KML and RTE and exports RTE, GPX, KML and FIT. Save a `.routeproj` to preserve the complete editable project, including unfinished edits and missing heights.

## Project format v2

This release opens and saves v2 `.routeproj` files. Opening a v1 project reports an unsupported version. Recovery starts in a separate v2 draft slot. The previous release can still open v1 projects and its own local draft. RTE files containing the former root META key `5` fail validation.

## Import behavior

FIT Course and GPS Activity sessions are supported. Enhanced altitude takes precedence over standard altitude; missing heights remain editable. Training measurements are not retained, and distances are calculated from geometry. Station matching uses recorded timestamps and distances where available to distinguish repeated visits.

GPX waypoints become checkpoints; KML points are matched to nearby routes and otherwise remain unassigned. Endpoint markers can supply start/finish names. KML heights without a declared altitude mode require confirmation on import.

## Export behavior

| Export     | Contents and limits                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| RTE        | Device route, stations, elevation and optional planned arrivals at stage ends. Processing preserves endpoints and stage boundaries.              |
| GPX 1.1    | Track vertices, elevation samples and named station waypoints. Waypoints cannot distinguish repeated visits.                                     |
| KML 2.2    | Route line and named station points. Absolute altitude requires a complete mean-sea-level profile; otherwise the preview explains the 2D export. |
| FIT Course | Distance, available heights and anchored course points linked to the intended visit. Synthetic timestamps order records one second apart.        |

RTE and project files preserve planned stage arrivals. GPX, KML and FIT exports omit these targets. Importing recorded timestamps leaves the plan empty.

Previews report stations that cannot be exported. Keep the project file to preserve all editor-specific information.

## RTE compatibility

RTE support targets the **December 1, 2026 draft of TRL-X Route 1.0**: [pinned specification and reference vectors](https://github.com/TRL-X/route-specification/tree/4717071435e0d6d656ea40775eeb502bbafa2317). Unknown noncritical sections and META extension keys are dropped; unknown critical sections are rejected. Reader limits are 64 MiB, 256 sections, one million GEOM/ELEV/GIDX records each, and 8 MiB / 24 nesting levels / 250,000 items for META. Devices may impose lower limits.

See the [user guide](user-guide.md#editing-routes) for the editing workflow and [architecture](architecture.md#route-document-model) for the project model.
