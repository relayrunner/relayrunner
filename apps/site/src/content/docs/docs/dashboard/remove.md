---
title: Remove RelayRunner
description: Switching jobs back, disconnecting machines and uninstalling the GitHub App.
sidebar:
  label: Remove
---

You can stop using RelayRunner at any time. Here's how to undo each part.

## 1. Switch your jobs back

For each routed job, delete its `relay-<job>` job and put a label back in `runs-on`:

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps: ...
```

Do this before uninstalling the App. A relay job with nobody to answer it stays queued until GitHub cancels it after 24 hours.

To pause routing without editing workflows, stop every machine and keep GitHub-hosted in the runner order. Jobs then run on GitHub.

## 2. Disconnect your machines

Stop `relayrunner connect` on each machine and remove it from the **Runners** page. To delete the CLI's files, remove `~/.relayrunner`.

## 3. Remove added runners

Remove any [existing runners](/docs/runners/self-hosted#runners-your-org-already-has) you added. This takes the RelayRunner label off them. The runners stay registered in your org.

## 4. Cancel your paid plan

If a workspace is on Paid, open **Billing › Plan** in the [dashboard](https://app.relayrunner.dev/settings/plan), choose **Manage billing** and cancel. Uninstalling the App doesn't cancel the plan. Owners and admins can still open the workspace afterwards to cancel it.

## 5. Uninstall the GitHub Apps

On GitHub, go to your organization's or account's **Settings → GitHub Apps** and uninstall **RelayRunner**, and **RelayRunner Checks** if you installed it.

This stops routing and makes the workspace inactive. Its settings and history stay, and installing the App on the same account again [brings it back](/docs/dashboard/workspaces#github-installation).

## 6. Delete the workspace

To delete a workspace and its data, an owner opens **Settings → General** and chooses **Delete workspace**. This also uninstalls the GitHub App if it's still installed. Members keep their own accounts and runners.

Cancel a paid plan that still renews first (step 4). If the workspace has credits left, email [feedback@relayrunner.dev](mailto:feedback@relayrunner.dev) and we'll refund them so you can delete it.

## 7. Delete your account

In the dashboard, go to **Settings → Profile** and choose **Delete account**. The dialog lists what goes before you confirm:

- Your profile, GitHub sign-in, agent access and email settings.
- Your personal runners. They stop taking jobs right away.
- The workspace for your own GitHub account, with its data. The GitHub App is uninstalled from your account too.

Workspaces for GitHub organizations stay for their other members, and Activity there keeps what happened without your name. If nobody else has signed in to an organization's workspace, you choose:

- If you're an owner or admin there, tick it to delete it too. This uninstalls the GitHub App from the organization. Leave it unticked to keep it for the organization.
- Otherwise, ask an organization owner to uninstall the App (step 5), or have someone else from the organization sign in first. Until then you can't delete your account.

If a workspace that goes with your account, or that only you are in, has a paid plan that still renews, cancel the plan first (step 4). If it has credits left, email [feedback@relayrunner.dev](mailto:feedback@relayrunner.dev) first.

To get a copy of your data, email [privacy@relayrunner.dev](mailto:privacy@relayrunner.dev). See [Data and privacy](/docs/reference/privacy).
