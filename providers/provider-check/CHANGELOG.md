# @relayrunner/provider-check

## 0.2.0

### Minor Changes

- 711c117: Check Provider API v1 without `accept`: starts send only the shape, and a 202's rate must be the cheapest routed price row that fits it. VA4 now sends a shape bigger than any row and expects `422 unsupported`.
