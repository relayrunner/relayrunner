# relayrunner-connector-arc

The connector reads one GitHub Actions Runner Controller (ARC) scale set through the Kubernetes API. It reports [pool status](../README.md) to an HTTPS receiver. It never connects to runner or listener pods.

Keep the connector and ARC listener running when worker pods reach zero. The receiver can then distinguish a pool waiting for work from a pool with no ready listener.

## Try a read-only observation

Use Go 1.25 or later. From this directory, replace the example values with an explicit trusted kubeconfig context, the exact GitHub organization label and your Kubernetes resource names.

```sh
go run ./cmd/relayrunner-connector-arc \
  --dry-run --context example-cluster \
  --organization example \
  --namespace arc-runners \
  --scale-set linux-build \
  --listener-namespace arc-systems
```

Use the `AutoscalingRunnerSet` resource name for `--scale-set`, even if you override the dispatch label on GitHub. The listener usually runs in the controller's namespace. Dry-run prints one observation and never calls a receiver. Inside the cluster, omit `--context` to use the pod's service account.

## How the connector estimates capacity

The connector reads ARC's `actions.github.com/v1alpha1` resources and Kubernetes Pods. The mappings below target ARC 0.15.1.

| Kubernetes source      | What the connector checks                                                                                                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AutoscalingRunnerSet` | The organization matches, ARC has reconciled the current generation and `spec.maxRunners` sets a finite slot limit.                                        |
| Listener Pod           | One active pod matches the scale set and namespace, has an `AutoscalingListener` owner, is running and has the Ready condition.                            |
| `EphemeralRunnerSet`   | The scale set owns this resource. ARC has applied the requested revision. The desired worker count comes from `spec.replicas`, which ARC can omit at zero. |
| `EphemeralRunner`      | The worker set owns each runner. Phase, job ID and readiness distinguish work in progress from idle runners. Only counts leave the cluster.                |

The connector sets `slots` from `maxRunners` and counts runners in ARC's `Running` phase for `running`. It estimates `assigned` from the desired replica count, subtracting confirmed idle runners up to `minRunners`. The estimate always includes at least the runners that are running or pending with a job ID. With `minRunners: 0`, a target of three workers consumes three slots even before the first worker starts.

Kubernetes can lag GitHub assignments. A warm runner starting up can also count as occupied until ARC confirms it is idle. For predictable capacity, [dedicate a scale set to relay jobs](../README.md#route-jobs-to-a-dedicated-pool). The router reserves each pick for up to two minutes while ARC catches up. A workflow using the scale set directly can still consume a reserved slot. A ready listener pod does not guarantee a live GitHub connection.

A pool with zero workers can report `ready`. A zero slot limit, deletion of the scale set or a missing or unready listener produces `unavailable`. API failures, mismatched owners, inconsistent state or ambiguous listeners produce `unknown`. Only ready observations include counts.

## Run in Kubernetes

Choose the architecture of the nodes that will run the connector. For AMD64, build from this directory with the following command. Use `linux/arm64` for ARM64 nodes.

```sh
docker build --platform linux/amd64 -t relayrunner-connector-arc:local .
```

The [example manifest](deploy/deployment.yaml) assumes the runner and controller namespaces already exist. Use an image available to your cluster and adjust the namespaces, role bindings, resource names, organization, pool ID and API base URL together. Use one deployment per pool with distinct resource names.

The `scratch` image contains only the static connector binary. Kubernetes supplies the trust roots at deployment.

- The Kubernetes client uses the projected `kube-root-ca.crt` bundle for the API server.
- The HTTPS receiver client uses `SSL_CERT_FILE`. Create a `relayrunner-receiver-ca` ConfigMap in the connector namespace with a `ca.crt` key containing the trusted PEM roots for the receiver. Restrict who can change it. Restart the connector pods after changing the bundle because Go caches the system roots.

Generate the ConfigMap for the example namespace from an approved bundle and include the output in your deployment.

```sh
kubectl -n arc-systems create configmap relayrunner-receiver-ca \
  --from-file=ca.crt=./receiver-roots.pem --dry-run=client -o yaml
```

[Register a pool](../README.md#register-a-pool) and set `--relayrunner-url` to the HTTPS API base ending in `/api`. Mount the pool-scoped token from the `token` key of a preexisting `relayrunner-pool-reporting` Secret in the connector namespace. The connector reads this file on each send. Kubernetes projects a separate rotating service account token for API reads.

The example scopes permissions by namespace.

- In the runner namespace, get the named `AutoscalingRunnerSet` and `EphemeralRunnerSet` and list `EphemeralRunner` resources.
- In the listener namespace, list pods.

The connector filters lists by labels. Kubernetes RBAC permits the service account to list all resources of the granted kind in each namespace, so use trusted namespaces. The roles grant no access to Secrets, pod proxies or writes. The example denies inbound connections where the cluster enforces NetworkPolicy. Allow outbound DNS, the Kubernetes API and the receiver in your network policy.

Every 30 seconds the connector reads the current resources and reports the result. Each read cycle has a 15-second deadline. The connector retries on the next cycle after a failure. Use `--once` for one report. In that mode a read or delivery failure exits with a nonzero status, even if the receiver accepted an unknown observation.

## Export OpenTelemetry

The connector exports traces, metrics and logs over OTLP/HTTP with protobuf when you set `OTEL_EXPORTER_OTLP_ENDPOINT`. Add the collector's base URL to the container's `env` list. The connector appends `/v1/traces`, `/v1/metrics` and `/v1/logs`.

```yaml
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: https://collector.example.invalid:4318
```

Allow outbound traffic to the collector and include its trusted root in the mounted `SSL_CERT_FILE` bundle. For local testing, you can use HTTP on loopback. Keep the collector URL free of credentials. If your collector requires authentication, supply `OTEL_EXPORTER_OTLP_HEADERS` from a separate Kubernetes Secret.

Use one endpoint for all three signals. If you set a signal-specific endpoint, the connector logs a configuration error and continues reporting pool status with telemetry disabled. It also continues reporting if the collector becomes unavailable.

The default service name is `relayrunner-connector-arc`. Set `OTEL_SERVICE_NAME` to override it or `OTEL_RESOURCE_ATTRIBUTES` to distinguish deployments. Omit the endpoint or set `OTEL_SDK_DISABLED=true` to disable export. A dry run always skips export.

Each reporting cycle produces the following signals.

| Signal  | What you can inspect                                                                                                                              |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trace   | The `report pool status` span contains `observe runner pool` and `send pool status` spans. A failed read and a failed delivery appear separately. |
| Metrics | The `relayrunner.pool.reports` counter counts attempts. The `relayrunner.pool.report.duration` histogram measures elapsed time in seconds.        |
| Log     | One structured record links the result to the trace.                                                                                              |

Use `relayrunner.pool.status` to filter by `ready`, `unavailable` or `unknown`. On failure, `error.type` identifies the failed step. The root span and log include `relayrunner.pool.slots`, `relayrunner.pool.assigned` and `relayrunner.pool.running` when capacity is known. The connector omits pool identifiers, job details and credentials from these signals.

## Test locally

```sh
go test -race ./...
go vet ./...
go test -v ./internal/connector -run TestConnectorToReceiver
```

The integration test uses a local Kubernetes API fixture and HTTPS receiver to exercise startup from zero, saturation, loss of Kubernetes access and recovery.

Only the Go tests read `RELAYRUNNER_CONNECTOR_ARC_*` variables. To test the built image, use a local Docker engine with host networking enabled. The test runs the container with a read-only filesystem, drops all capabilities and uses loopback HTTPS fixtures with test credentials. Match the platform to your image.

```sh
RELAYRUNNER_CONNECTOR_ARC_IMAGE=relayrunner-connector-arc:local \
RELAYRUNNER_CONNECTOR_ARC_PLATFORM=linux/amd64 \
  go test -count=1 -v -run '^TestDocker(Image|Telemetry)$' ./integration
```

## Compare the image with a live cluster

Use a trusted kubeconfig context with read access to the scale set, worker resources and listener pods. Replace the example values with your cluster settings.

```sh
RELAYRUNNER_CONNECTOR_ARC_CONTEXT=example-cluster \
RELAYRUNNER_CONNECTOR_ARC_ORGANIZATION=example \
RELAYRUNNER_CONNECTOR_ARC_NAMESPACE=arc-runners \
RELAYRUNNER_CONNECTOR_ARC_LISTENER_NAMESPACE=arc-systems \
RELAYRUNNER_CONNECTOR_ARC_SCALE_SET=linux-build \
RELAYRUNNER_CONNECTOR_ARC_IMAGE=relayrunner-connector-arc:local \
RELAYRUNNER_CONNECTOR_ARC_PLATFORM=linux/amd64 \
  go test -count=1 -v -run '^TestDockerCluster$' ./integration
```

The host reads the Kubernetes API and keeps a filtered snapshot in memory. The container reads that snapshot over loopback HTTPS and submits its observation to the local reference receiver. The test compares the reported counts with the host observation. The container never receives your kubeconfig. The test leaves the cluster unchanged and does not trigger a workflow or exercise the deployed service account's RBAC.
