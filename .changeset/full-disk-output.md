---
"relayrunner": patch
---

`relayrunner connect` keeps running when its output can't be written, such as to a log file on a full disk. It also deletes what it no longer needs from `~/.relayrunner`: older versions of GitHub's runner, unfinished downloads, unused job slots, files and stopped VMs left by jobs that were cut short, and the runner's logs after 7 days or 50 MB a slot. `isolated.log` starts over at 5 MB.
