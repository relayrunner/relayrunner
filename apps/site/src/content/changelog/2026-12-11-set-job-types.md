---
title: Set a job's type yourself
date: 2026-12-11
type: Feature
description: Pick a job's type on Performance › Job types or in relayrunner.yml, including custom types like plan.
---

- **Pick a type in the dashboard.** On Performance › Job types, click the pencil next to a job to give it a built-in type or a custom one. See [Job types](/docs/dashboard/job-types).
- **Or set types in `relayrunner.yml`.** A `job-types` map sets types by job name, with `*` wildcards, and wins over the dashboard. See [Repo config](/docs/reference/repo-config#job-types).
- **Custom types.** Any name that isn't a built-in type, such as `plan`, gets its own row and color.
- **Infrastructure jobs sort by name.** Terraform and OpenTofu applies, Ansible playbooks and Flux reconciles count as deploys; `tflint`, `checkov`, `ansible-lint`, `kubeconform` and `terraform validate` as lint; Molecule and Terratest as tests.

Suggested by [@jochocki](https://github.com/jochocki).
