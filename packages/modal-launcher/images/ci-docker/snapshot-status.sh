#!/bin/bash
# Runner hook before each job in snapshot mode: say what the launcher mounted.
echo "[relayrunner] cache: $(cat /tmp/relayrunner-cache/mounted 2>/dev/null || echo 'no snapshot mounted (the launcher never confirmed one)')"
