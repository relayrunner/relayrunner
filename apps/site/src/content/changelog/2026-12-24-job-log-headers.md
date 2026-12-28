---
title: Send job logs to their own dataset
date: 2026-12-24
type: Feature
description: Give job logs different headers from your traces, so tools like Axiom can keep the two in separate datasets.
---

- **Headers for job logs.** Under **Settings → Telemetry**, add a header that goes only with job logs, or give logs a different value for one your traces already use. In Axiom, a second `X-Axiom-Dataset` puts logs in their own dataset, which its trace and log correlations need. See [Headers for job logs](/docs/dashboard/telemetry#headers-for-job-logs).
- **Nothing to change otherwise.** Headers you don't set for logs still come from your trace settings.
