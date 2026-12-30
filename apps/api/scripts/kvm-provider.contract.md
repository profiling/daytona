# KVM runner v1 contract test

From the workspace root, with API dependencies installed, Python 3 available and `KVM_PROVIDER_DIR` set to a trusted local Provider checkout:

```sh
NO_PROXY=127.0.0.1 node --test apps/api/scripts/kvm-provider.contract.mjs
```

This imports the adapter, sandbox actions, managers, stop service and the checkout's `server.mjs`. It starts a loopback HTTP server on an ephemeral port with a temporary store, fixture runner identities and a stub host worker. Manager tests use in-memory repositories, locks and lookup services. They do not exercise the Nest HTTP API, real scheduling, a VM or Windows.

## Integration test

Build the API first (`NX_NO_CLOUD=true npx nx build api`, so that no run data leaves the machine). Docker is required:

```sh
NO_PROXY='*' node apps/api/scripts/kvm-provider.integration.mjs
```

This runs the built API with its real crons, migrations, PostgreSQL and Redis against the checkout's `server.mjs` with a stub host worker. It covers an API kill and restart during a create, lock expiry, lasting 503, 504 followed by success, failure or refused connections, and an offline runner. For stop and start it covers a late success after 504, refused connections, lasting 503 and an offline runner, with expiry and recovery, and a delete that is accepted while recover waits for the runner. It takes about two minutes. Only the 15-minute deadline is simulated, by moving the persisted start time back. Use `KVM_POSTGRES_IMAGE` and `KVM_REDIS_IMAGE` for local images and `KVM_API_LOG` to keep the API log. The containers have the label `kvm-integration=1` and are removed at the end. No VM or Windows is involved.

## Mapping

- Register a `kvm-v1` Windows runner. An active Windows snapshot must be available in its region. `Snapshot.ref` is the exact `id` of an admitted Windows item in `GET /v1/templates`, not the display name or an OCI tag. No registry pull, snapshot creation or implicit template selection occurs. OCI size, hash and command fields in `RunnerSnapshotInfo` are empty placeholders.
- Create sends only `id`, `template`, `cpu` (vCPUs), `memory` (from `mem`, GiB), `disk` (data disk, GiB) and `gpu` (only zero is available). The sandbox ID is the create idempotency key. Match snapshot resources to the fixed template: smaller requests do not shrink the VM. Provider `resources` describes the allocation; the generic adapter response is not an allocation report.
- Names, organization labels and class stay in the control plane. The default `daytona` OS user is not a VM account selector. No toolbox daemon runs here: the global daemon telemetry endpoint and guest auth token are not sent. Only the runner Bearer credential authenticates Provider operations. Health checks also call authenticated `/v1/info`; stopped VMs still consume slots. Older servers without `startedSlots` report occupancy as a fallback estimate.
- Nonempty environment, additional metadata, mounts, egress restrictions, linked networking, public access, custom OS users, registry and entrypoint settings are rejected, not emulated. Creation boots the VM. `skipStart` and immediate force stop are unsupported. Start, stop and delete have no body. Upgrade the adapter before enabling strict validation on these endpoints.
- State comes from `GET /v1/sandboxes/:id`, including the `destroyed` tombstone. HTTP errors preserve status and Provider code. A denied catalog task can return HTTP 200 with `status: rejected`; inspect `refused`, timeout and truncation information. Task submission and lookup are not SSH, an interactive session or a general command API.

## Recovery and rejection

- Each KVM create has one durable record: a `job` row whose ID is the sandbox ID. It stores the original runner, the idempotency key and the time the request was sent. No runner polls it and the stale-job cron skips it.
- The create request is sent once. A connection refused before anything was sent gives that right back. After any other transport error, a `408`, `425`, `429`, `502`, `503` or `504`, or an answer without a Provider code, the outcome is unknown: the sandbox stays pending on its original runner and each state sync only sends GET. It never sends create again and never changes the runner.
- A Provider error with any other code is an explicit failure: `ERROR`, not recoverable, not created again. A GET that reports `error` or `destroyed` is also a failure. A 404 is not.
- The outcome must be known 15 minutes after the request was sent, or after the record was made if nothing was sent. A separate one-minute cron applies this while the runner is offline. After that, automatic work stops. The sandbox becomes `ERROR` with `recoverable: true` and keeps its runner.
- Recover reads the original runner. `started` or `stopped` restores the sandbox after a quota check; `destroyed`, or `error` for a create, makes the failure final; anything else returns 409 and changes nothing.
- Start and stop write `STARTING` or `STOPPING` before the request leaves. Only the state on the original runner, or an explicit Provider failure of that request, settles them. A connection error, a 503 or a 504 does not. While the runner still shows the old state, each sync sends the same start or stop again: the Provider runs them idempotently and answers 409 `OPERATION_IN_PROGRESS` while an earlier one still runs.
- A start or stop has the same 15-minute deadline and the same recoverable `ERROR`. Its start time is a Redis key, `sandbox:<id>:kvm-operation-started-at`; losing it only restarts the clock. The Provider shows the old state while a start or stop runs, so recover also asks the runner for the state it shows. That changes nothing on the host, and a 409 means that the state is not settled yet: recover then returns 409 and the sandbox stays recoverable.
- An explicit Provider failure of a start or stop, such as `STOP_INCOMPLETE`, `QEMU_START_FAILED` or `PARTIAL_LAUNCH`, sets `ERROR` at once with `recoverable: true`. The runner and the data stay, and recover restores the state that the original runner reports. Not recoverable: `SANDBOX_DESTROYED` and `INSTANCE_DESTROYED` (the instance is gone); `OWNER_MISMATCH`, `INSTANCE_NOT_OWNED` and `PROCESS_IDENTITY_UNCERTAIN` (the instance is not provably this sandbox's).
- Known limit: after `PARTIAL_LAUNCH` the Provider reports `error` until a stop succeeds on it. Recover does not send that stop; it returns 409 until an operator has ended the incomplete process pair on the original runner.
- Known limit: an explicit failure that arrives after the 30-second state-change lock has expired is not written. The next sync sends the request again, until a failure arrives in time or the 15-minute deadline passes.
- `INSTANCE_ROOT_DEVICE_MISMATCH` means that the instance disk is not mounted, not that the sandbox failed. The outcome stays unknown for create, start, stop and recover. `SANDBOX_DESTROYED` stays a final failure.
- Deleting an `ERROR` sandbox on a KVM runner sets `DESTROYING` and stays pending until that runner confirms it. Errors are retried on the next sync, and the seven-day cleanup skips these rows.
- A KVM 404 on GET or DELETE is ambiguous. Keep the pending deletion and runner binding. Check routing and runner identity; the `destroyed` tombstone confirms removal. The only exceptions are a create that was never sent, and one that failed explicitly when the same runner no longer knew the sandbox right after that failure.
- Known limit: Provider v1 deletes its record after it cleans up a failed create. If that happens after a 504, GET only returns 404. The create then expires, and its deletion stays pending until the Provider can confirm it or an operator checks the host.
- Force stop is rejected before the service writes intent. Task requests only accept `task`, `params`, `timeoutSeconds`, `actorRef`, and `idempotencyKey`; unknown fields fail before HTTP.
- Propagation rechecks KVM template entries in `ERROR`. Only a successful admission check returns the entry to `READY` and clears the previous error.
