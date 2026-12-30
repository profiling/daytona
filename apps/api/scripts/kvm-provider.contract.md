# KVM runner v1 contract test

From the workspace root, with API dependencies installed, Python 3 available and `KVM_PROVIDER_DIR` set to a trusted local Provider checkout:

```sh
NO_PROXY=127.0.0.1 node --test apps/api/scripts/kvm-provider.contract.mjs
```

This imports the adapter, sandbox actions, managers, stop service and the checkout's `server.mjs`. It starts a loopback HTTP server on an ephemeral port with a temporary store, fixture runner identities and a stub host worker. Manager tests use in-memory repositories, locks and lookup services. They do not exercise the Nest HTTP API, real scheduling, a VM or Windows.

## Mapping

- Register a `kvm-v1` Windows runner. An active Windows snapshot must be available in its region. `Snapshot.ref` is the exact `id` of an admitted Windows item in `GET /v1/templates`, not the display name or an OCI tag. No registry pull, snapshot creation or implicit template selection occurs. OCI size, hash and command fields in `RunnerSnapshotInfo` are empty placeholders.
- Create sends only `id`, `template`, `cpu` (vCPUs), `memory` (from `mem`, GiB), `disk` (data disk, GiB) and `gpu` (only zero is available). The sandbox ID is the create idempotency key. Match snapshot resources to the fixed template: smaller requests do not shrink the VM. Provider `resources` describes the allocation; the generic adapter response is not an allocation report.
- Names, organization labels and class stay in the control plane. The default `daytona` OS user is not a VM account selector. No toolbox daemon runs here: the global daemon telemetry endpoint and guest auth token are not sent. Only the runner Bearer credential authenticates Provider operations. Health checks also call authenticated `/v1/info`; stopped VMs still consume slots. Older servers without `startedSlots` report occupancy as a fallback estimate.
- Nonempty environment, additional metadata, mounts, egress restrictions, linked networking, public access, custom OS users, registry and entrypoint settings are rejected, not emulated. Creation boots the VM. `skipStart` and immediate force stop are unsupported. Start, stop and delete have no body. Upgrade the adapter before enabling strict validation on these endpoints.
- State comes from `GET /v1/sandboxes/:id`, including the `destroyed` tombstone. HTTP errors preserve status and Provider code. A denied catalog task can return HTTP 200 with `status: rejected`; inspect `refused`, timeout and truncation information. Task submission and lookup are not SSH, an interactive session or a general command API.

## Recovery and rejection

- On `504 HOST_WORKER_TIMEOUT` or `503 HOST_WORKER_UNAVAILABLE` during KVM create, the pending sandbox stays on the original runner. The next state sync replays create with the original sandbox ID and key. It does not reassign the sandbox. Once the request succeeds, the manager reads the current state. If the worker died, the Provider needs restart reconciliation.
- A KVM 404 on GET or DELETE is ambiguous. Keep the pending deletion and runner binding. Check routing and runner identity; only the explicit `destroyed` tombstone confirms removal.
- Force stop is rejected before the service writes intent. Task requests only accept `task`, `params`, `timeoutSeconds`, `actorRef`, and `idempotencyKey`; unknown fields fail before HTTP.
- Propagation rechecks KVM template entries in `ERROR`. Only a successful admission check returns the entry to `READY` and clears the previous error.
