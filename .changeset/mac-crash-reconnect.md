---
"@relayrunner/mac": patch
---

A full disk no longer crashes the part of the app that runs jobs. If it crashes for another reason, your Mac goes back online by itself, after any job that's still running finishes. The app also takes less disk space: it deletes older versions of GitHub's runner and files left by jobs that were cut short, and its log starts over at 5 MB.
