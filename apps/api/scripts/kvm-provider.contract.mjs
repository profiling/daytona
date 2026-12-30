/*
 * Copyright 2025 Daytona Platforms Inc.
 * SPDX-License-Identifier: AGPL-3.0
 */

// Run explicitly with a trusted local checkout. No external URL or host configuration is used.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const { config } = require('ts-node').register({
  project: fileURLToPath(new URL('../tsconfig.spec.json', import.meta.url)),
  transpileOnly: true,
})
require('tsconfig-paths').register({ baseUrl: config.options.baseUrl, paths: config.options.paths })
const { SandboxManager } = require('../src/sandbox/managers/sandbox.manager.ts')
const { SandboxStartAction } = require('../src/sandbox/managers/sandbox-actions/sandbox-start.action.ts')
const { SandboxStopAction } = require('../src/sandbox/managers/sandbox-actions/sandbox-stop.action.ts')
const { SandboxDestroyAction } = require('../src/sandbox/managers/sandbox-actions/sandbox-destroy.action.ts')
const { SandboxService } = require('../src/sandbox/services/sandbox.service.ts')
const { SnapshotManager } = require('../src/sandbox/managers/snapshot.manager.ts')
const { Sandbox } = require('../src/sandbox/entities/sandbox.entity.ts')
const { RunnerAdapterKvm } = require('../src/sandbox/runner-adapter/runnerAdapter.kvm.ts')
const { JobService } = require('../src/sandbox/services/job.service.ts')
// Absent on revisions before the durable create record, where the regressions below must fail on behavior.
const recordFile = fileURLToPath(new URL('../src/sandbox/services/kvm-create-record.service.ts', import.meta.url))
const { KvmCreateRecordService } = existsSync(recordFile) ? require(recordFile) : {}
if (!process.env.KVM_PROVIDER_DIR) throw new Error('Set KVM_PROVIDER_DIR to a local Provider checkout')
const { createProviderServer } = await import(pathToFileURL(resolve(process.env.KVM_PROVIDER_DIR, 'server.mjs')))

const template = 'win11-kvm-sealed-v3'
const sandbox = {
  id: 'sb-contract',
  name: 'example',
  organizationId: 'example-org',
  sandboxClass: 'windows',
  cpu: 4,
  mem: 4,
  disk: 20,
  gpu: 0,
  env: {},
}
const metadata = { organizationId: sandbox.organizationId, organizationName: 'example', limitNetworkEgress: 'false' }
const apiError = (statusCode, code) => ({ name: 'RunnerApiError', statusCode, code })

async function fixture(t, callTimeoutMs) {
  const dataDir = mkdtempSync(join(tmpdir(), 'kvm-contract-'))
  const runnersFile = join(dataDir, 'runners.json')
  const runners = ['fixture-a', 'fixture-b'].map((runnerId) => ({
    runnerId,
    keySha256: createHash('sha256').update(runnerId).digest('hex'),
  }))
  writeFileSync(runnersFile, JSON.stringify({ runners }), { mode: 0o600 })
  const provider = await createProviderServer({
    mode: 'stub',
    host: '127.0.0.1',
    port: 0,
    maxSlots: 1,
    callTimeoutMs,
    dataDir,
    runnersFile,
    env: { PATH: process.env.PATH },
  })
  t.after(async () => {
    await provider.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const connect = async (apiKey = 'fixture-a') => {
    const adapter = new RunnerAdapterKvm()
    await adapter.init({ apiUrl: `http://127.0.0.1:${provider.port}/`, apiKey, cpu: 4, memoryGiB: 4, diskGiB: 20 })
    return adapter
  }
  return { connect, provider }
}

// Supports the plain values and the IsNull() and Not() operators that the create record uses.
const matches = (row, criteria) =>
  Object.entries(criteria).every(([key, expected]) => {
    if (expected?.type === 'isNull') return row[key] == null
    if (expected?.type === 'not') return row[key] !== expected.value
    return row[key] === expected
  })

function jobTable() {
  const rows = new Map()
  return {
    rows,
    findOneBy: async ({ id }) => (rows.has(id) ? Object.assign(Object.create(rows.get(id)), rows.get(id)) : null),
    insert: async (job) => {
      if (rows.has(job.id)) throw Object.assign(new Error('duplicate key'), { code: '23505' })
      rows.set(job.id, Object.assign(Object.create(Object.getPrototypeOf(job)), job))
    },
    update: async (criteria, change) => {
      const row = rows.get(criteria.id)
      if (!row || !matches(row, criteria)) return { affected: 0 }
      Object.assign(row, change)
      return { affected: 1 }
    },
  }
}

// Real manager, actions, adapter and HTTP. Only persistence, locks and lookup services are in memory.
function controlPlane(adapter, overrides = {}) {
  const runner = { id: 'runner', apiVersion: 'kvm-v1', region: 'test', state: 'ready' }
  const row = Object.assign(new Sandbox(), sandbox, {
    snapshot: 'windows',
    runnerId: runner.id,
    state: 'unknown',
    desiredState: 'started',
    pending: true,
    autoDeleteInterval: -1,
    ...overrides,
  })
  const snapshot = { ref: template, sandboxClass: row.sandboxClass }
  const locks = new Map()
  const writes = []
  const update = async (id, { updateData, whereCondition = {} }) => {
    assert.equal(id, row.id)
    assert.ok(matches(row, whereCondition), 'conditional update lost')
    writes.push(updateData)
    Object.assign(row, updateData).enforceInvariants()
    return row
  }
  const jobs = jobTable()
  const deps = {
    logger: { error: () => undefined, warn: () => undefined, debug: () => undefined, log: () => undefined },
    sandboxRepository: { findOneOrFail: async () => row, find: async () => [row], update, updateWhere: update },
    kvmCreateRecordService: KvmCreateRecordService && new KvmCreateRecordService(jobs),
    redisLockProvider: {
      lock: async (key, _, code) => !locks.has(key) && !!locks.set(key, code),
      getCode: async (key) => locks.get(key) ?? null,
      unlock: async (key) => {
        locks.delete(key)
      },
    },
    runnerService: {
      findOneOrFail: async (id) => {
        assert.equal(id, runner.id)
        return runner
      },
      findOne: async (id) => (id === runner.id ? runner : null),
      findAllNotReady: async (apiVersion) =>
        runner.apiVersion === apiVersion && runner.state !== 'ready' ? [runner] : [],
      getRunnerApiVersion: async () => runner.apiVersion,
    },
    runnerAdapterFactory: {
      create: async (target) => {
        assert.equal(target, runner)
        return adapter
      },
    },
    snapshotService: { getSnapshotByName: async () => snapshot },
    organizationService: { findOne: async () => ({}), assertOrganizationIsNotSuspended: () => undefined },
    sandboxActivityService: { getLastActivityAt: async () => new Date() },
    configService: { get: () => undefined },
  }
  const manager = Object.assign(Object.create(SandboxManager.prototype), deps, {
    activeJobs: new Set(),
    sandboxStartAction: Object.assign(Object.create(SandboxStartAction.prototype), deps),
    sandboxStopAction: Object.assign(Object.create(SandboxStopAction.prototype), deps),
    sandboxDestroyAction: Object.assign(Object.create(SandboxDestroyAction.prototype), deps),
  })
  const service = Object.assign(Object.create(SandboxService.prototype), deps, {
    findOneByIdOrName: async () => row,
    eventEmitter: { emit: () => true },
    sandboxForkRepository: { find: async () => [], findOne: async () => null, count: async () => 0 },
    regionService: { findOne: async () => ({ id: runner.region }) },
    quotaChecks: 0,
    validateOrganizationQuotas: async () => {
      service.quotaChecks++
      return {}
    },
  })
  return {
    row,
    runner,
    snapshot,
    deps,
    writes,
    service,
    manager,
    jobs,
    locks,
    sync: () => manager.syncInstanceState(row.id),
    // Moves the persisted start of the create, start or stop past its deadline.
    passDeadline: () => {
      const past = new Date(Date.now() - 16 * 60_000)
      for (const job of jobs.rows.values()) {
        job.createdAt = past
        if (job.startedAt) job.startedAt = past
      }
      for (const key of locks.keys()) {
        if (key.endsWith(':kvm-operation-started-at')) locks.set(key, { getCode: () => String(past.getTime()) })
      }
    },
  }
}

// Counts what really reaches the Provider.
function countRequests(provider) {
  const count = { POST: 0, GET: 0, DELETE: 0 }
  provider.server.on('request', (req) => {
    if (/^\/v1\/sandboxes(\/[^/]+)?$/.test(req.url)) count[req.method]++
  })
  return count
}

// Replaces one operation of the host worker. Other operations keep the stub's behavior.
function onWorker(provider, name, handler) {
  const call = provider.worker.call.bind(provider.worker)
  const count = { runs: 0 }
  provider.worker.call = async (op, ...args) => {
    if (op !== name) return call(op, ...args)
    count.runs++
    return handler(() => call(op, ...args))
  }
  return count
}
const onWorkerCreate = (provider, handler) => onWorker(provider, 'create', handler)

async function refusedAdapter() {
  const server = createServer()
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address()
  await new Promise((done) => server.close(done))
  const adapter = new RunnerAdapterKvm()
  await adapter.init({ apiUrl: `http://127.0.0.1:${port}/`, apiKey: 'fixture-a', cpu: 4, memoryGiB: 4, diskGiB: 20 })
  return adapter
}

// The answers of a Provider whose instance disk is not mounted. The stub worker cannot produce them.
async function unmountedAdapter(t) {
  const code = 'INSTANCE_ROOT_DEVICE_MISMATCH'
  const server = createHttpServer((req, res) => {
    res.writeHead(req.method === 'GET' ? 200 : 503, { 'content-type': 'application/json' })
    res.end(JSON.stringify(req.method === 'GET' ? { state: 'error', errorReason: code } : { code, message: code }))
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => (server.closeAllConnections(), server.close()))
  const adapter = new RunnerAdapterKvm()
  await adapter.init({ apiUrl: `http://127.0.0.1:${server.address().port}/`, apiKey: 'fixture-a' })
  return adapter
}

function assertExpired({ row }) {
  assert.equal(row.state, 'error')
  assert.equal(row.pending, false)
  assert.equal(row.recoverable, true)
  assert.equal(row.runnerId, 'runner')
  assert.match(row.errorReason, /outcome is still unknown/)
}

const workerError = (code, status = 500) => Object.assign(new Error(code), { code, status })

test('review: manager converges after 504 on the original runner, ID and key', async (t) => {
  const { connect, provider } = await fixture(t, 200)
  const adapter = await connect()
  const { row, sync, writes } = controlPlane(adapter)
  const call = provider.worker.call.bind(provider.worker)
  const keys = []
  const statuses = []
  provider.server.on('request', (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/sandboxes') {
      keys.push(req.headers['idempotency-key'])
      res.on('finish', () => statuses.push(res.statusCode))
    }
  })
  let creates = 0
  const { promise, resolve: release } = Promise.withResolvers()
  provider.worker.call = async (op, ...args) => {
    if (op === 'create') {
      creates++
      await promise
    }
    return call(op, ...args)
  }
  try {
    await sync()
    assert.equal((await adapter.sandboxInfo(row.id)).state, 'creating')
    assert.equal(row.pending, true)
    assert.equal(row.runnerId, 'runner')
  } finally {
    release()
  }
  await sync() // the manager alone must reconcile the late result
  assert.equal((await adapter.sandboxInfo(row.id)).state, 'started')
  assert.equal(row.state, 'started')
  assert.deepEqual(statuses, [504])
  assert.equal(row.runnerId, 'runner')
  assert.equal(
    writes.some((change) => change.state === 'error'),
    false,
  )
  assert.equal(creates, 1)
  assert.deepEqual(keys, [row.id]) // sent once; the late result comes from GET
})

test('create: repeated 503 stays undecided, then expires and can be deleted', async (t) => {
  const { connect, provider } = await fixture(t)
  const adapter = await connect()
  const plane = controlPlane(adapter)
  const { row, sync, service } = plane
  const requests = countRequests(provider)
  const worker = onWorkerCreate(provider, async () => {
    throw workerError('HOST_WORKER_UNAVAILABLE', 503)
  })
  for (let i = 0; i < 21; i++) await sync()
  assert.equal(row.pending, true)
  assert.equal(row.desiredState, 'started')
  assert.equal(requests.POST, 1)
  assert.equal(worker.runs, 1)
  await assert.rejects(service.destroy(row.id, row.organizationId), /in progress/i)

  plane.passDeadline()
  await sync()
  assertExpired(plane)
  const before = { ...requests }
  await sync()
  assert.deepEqual(requests, before) // no automatic work after the deadline

  await service.destroy(row.id, row.organizationId)
  assert.equal(row.state, 'destroying')
  await sync()
  assert.equal(row.state, 'destroyed')
  assert.equal((await adapter.sandboxInfo(row.id)).state, 'destroyed')
  assert.equal(requests.POST, 1)
})

test('create: a failure after 504 is never created again and is not released by 404', async (t) => {
  const { connect, provider } = await fixture(t, 100)
  const plane = controlPlane(await connect())
  const { row, sync, service } = plane
  const requests = countRequests(provider)
  const worker = onWorkerCreate(provider, async () => {
    await delay(145)
    throw workerError('DISK_CREATE_FAILED')
  })
  await sync()
  await delay(200)
  for (let i = 0; i < 3; i++) await sync()
  assert.equal(worker.runs, 1)
  assert.equal(requests.POST, 1)
  assert.equal(row.pending, true)

  plane.passDeadline()
  await sync()
  assertExpired(plane)
  await assert.rejects(service.recover(row.id, {}), { status: 409 })
  assertExpired(plane)

  await service.destroy(row.id, row.organizationId)
  await sync()
  assert.equal(row.state, 'destroying')
  assert.equal(row.pending, true)
  assert.equal(row.runnerId, 'runner')
  assert.equal(requests.POST, 1)
})

test('create: an explicit failure with verified cleanup is final and deletable', async (t) => {
  const { connect, provider } = await fixture(t)
  const { row, sync, service } = controlPlane(await connect())
  const requests = countRequests(provider)
  const worker = onWorkerCreate(provider, async () => {
    throw workerError('DISK_CREATE_FAILED')
  })
  await sync()
  await sync()
  assert.equal(row.state, 'error')
  assert.equal(row.recoverable, false)
  assert.match(row.errorReason, /DISK_CREATE_FAILED/)
  assert.equal(worker.runs, 1)
  assert.equal(requests.POST, 1)
  await service.destroy(row.id, row.organizationId)
  await sync()
  assert.equal(row.state, 'destroyed')
})

test('create: an explicit failure without verified cleanup is not released by 404', async (t) => {
  const { connect, provider } = await fixture(t)
  const adapter = await connect()
  const { row, deps, sync, service } = controlPlane(adapter)
  const call = provider.worker.call.bind(provider.worker)
  let broken = true
  provider.worker.call = async (op, ...args) => {
    if (op === 'create') throw workerError('DISK_CREATE_FAILED')
    if (broken && ['destroy', 'rollback_create'].includes(op)) throw workerError('DISK_BUSY')
    return call(op, ...args)
  }
  await sync()
  assert.equal(row.state, 'error')
  assert.equal(row.recoverable, false)
  assert.equal((await adapter.sandboxInfo(row.id)).state, 'error')
  await service.destroy(row.id, row.organizationId)
  await sync()
  deps.runnerAdapterFactory.create = async () => connect('fixture-b')
  await sync()
  assert.equal(row.state, 'destroying')
  assert.equal(row.pending, true)
  deps.runnerAdapterFactory.create = async () => adapter
  broken = false
  await sync()
  assert.equal(row.state, 'destroyed')
})

test('create: a refused connection after 504 stays undecided until the runner answers', async (t) => {
  const { connect, provider } = await fixture(t, 100)
  const adapter = await connect()
  const { row, deps, sync, writes } = controlPlane(adapter)
  const requests = countRequests(provider)
  const { promise, resolve: release } = Promise.withResolvers()
  onWorkerCreate(provider, async (create) => {
    await promise
    return create()
  })
  await sync()
  release()
  const refused = await refusedAdapter()
  deps.runnerAdapterFactory.create = async () => refused
  await sync()
  assert.equal((await adapter.sandboxInfo(row.id)).state, 'started')
  assert.notEqual(row.state, 'error')
  assert.equal(row.pending, true)
  deps.runnerAdapterFactory.create = async () => adapter
  await sync()
  assert.equal(row.state, 'started')
  assert.equal(row.pending, false)
  assert.equal(requests.POST, 1)
  assert.equal(
    writes.some((change) => change.state === 'error'),
    false,
  )
})

test('create: a connection refused before anything was sent keeps the right to send once', async (t) => {
  const { connect, provider } = await fixture(t)
  const adapter = await connect()
  const { row, deps, sync } = controlPlane(adapter)
  const requests = countRequests(provider)
  const refused = await refusedAdapter()
  deps.runnerAdapterFactory.create = async () => refused
  await sync()
  assert.equal(row.state, 'unknown')
  assert.equal(row.pending, true)
  deps.runnerAdapterFactory.create = async () => adapter
  await sync()
  assert.equal(row.state, 'started')
  assert.equal(requests.POST, 1)
})

test('create: an offline runner still reaches the deadline and recovers in place', async (t) => {
  const { connect, provider } = await fixture(t, 100)
  const adapter = await connect()
  const plane = controlPlane(adapter)
  const { row, runner, deps, manager, sync, service, jobs } = plane
  const requests = countRequests(provider)
  onWorkerCreate(provider, async (create) => {
    await delay(145)
    return create()
  })
  await sync()
  const refused = await refusedAdapter()
  runner.state = 'unresponsive'
  deps.runnerAdapterFactory.create = async () => refused
  assert.equal(typeof manager.syncOfflineKvmCreates, 'function', 'nothing scans offline KVM runners')
  await manager.syncOfflineKvmCreates()
  assert.equal(row.pending, true)
  plane.passDeadline()
  await manager.syncOfflineKvmCreates()
  assertExpired(plane)
  const record = jobs.rows.get(row.id)
  assert.equal(record.runnerId, 'runner')
  assert.equal(record.resourceId, row.id)
  assert.equal(JSON.parse(record.payload).idempotencyKey, row.id)
  await assert.rejects(service.recover(row.id, {}), { status: 409 })
  assertExpired(plane)

  await delay(200)
  runner.state = 'ready'
  deps.runnerAdapterFactory.create = async () => adapter
  await service.recover(row.id, {})
  assert.equal(row.state, 'started')
  assert.equal(row.desiredState, 'started')
  assert.equal(row.errorReason, null)
  assert.equal(row.recoverable, false)
  assert.equal(row.runnerId, 'runner')
  assert.equal(service.quotaChecks, 1)
  assert.equal(requests.POST, 1)
})

test('create: deletion after expiry waits for the original runner', async (t) => {
  const { connect, provider } = await fixture(t, 100)
  const adapter = await connect()
  const plane = controlPlane(adapter)
  const { row, deps, sync, service } = plane
  onWorkerCreate(provider, async (create) => {
    await delay(145)
    return create()
  })
  const refused = await refusedAdapter()
  await sync()
  deps.runnerAdapterFactory.create = async () => refused
  plane.passDeadline()
  await sync()
  assertExpired(plane)
  await service.destroy(row.id, row.organizationId)
  for (const target of [refused, await connect('fixture-b')]) {
    deps.runnerAdapterFactory.create = async () => target
    await sync()
    assert.equal(row.state, 'destroying')
    assert.equal(row.pending, true)
    assert.equal(row.runnerId, 'runner')
  }
  await delay(200)
  assert.equal((await adapter.sandboxInfo(row.id)).state, 'started')
  deps.runnerAdapterFactory.create = async () => adapter
  await sync()
  assert.equal(row.state, 'destroyed')
  assert.equal((await adapter.sandboxInfo(row.id)).state, 'destroyed')
})

test('create records are not stale jobs, and only KVM rows survive the seven-day cleanup', async () => {
  const { deps, service } = controlPlane({})
  const lookup = { redisLockProvider: { lock: async () => true, unlock: async () => undefined } }
  const failed = []
  const job = (id, payload) => ({ id, type: 'CREATE_SANDBOX', getPayload: () => payload })
  const batches = [[job('record', { kvmCreate: true }), job('stale', {})], []]
  await Object.assign(Object.create(JobService.prototype), deps, lookup, {
    jobRepository: { find: async () => batches.shift() ?? [] },
    updateJobStatus: async (id) => failed.push(id),
  }).handleStaleJobs()
  assert.deepEqual(failed, ['stale'])

  const criteria = []
  service.sandboxRepository = { delete: async (where) => (criteria.push(where), { affected: 0 }) }
  service.redisLockProvider = lookup.redisLockProvider
  for (const runners of [[], [{ id: 'runner' }]]) {
    service.runnerRepository = { find: async () => runners }
    await service.cleanupStaleErrorSandboxes()
  }
  assert.deepEqual(Object.keys(criteria[0]), ['state', 'desiredState', 'updatedAt'])
  assert.equal(criteria[1].runnerId.type, 'or') // null, or not a KVM runner
})

for (const [op, before, during, after] of [
  ['stop', 'started', 'stopping', 'stopped'],
  ['start', 'stopped', 'starting', 'started'],
]) {
  // A sandbox that really exists on the Provider in the old state, with the opposite state requested.
  const requested = async (t, callTimeoutMs) => {
    const { connect, provider } = await fixture(t, callTimeoutMs)
    const adapter = await connect()
    await adapter.createSandbox(sandbox, template)
    if (before === 'stopped') await adapter.stopSandbox(sandbox.id)
    const plane = controlPlane(adapter, { state: before, desiredState: after })
    const creates = onWorkerCreate(provider, (create) => create())
    const through = (target) => (plane.deps.runnerAdapterFactory.create = async () => target)
    const assertUndecided = () => {
      assert.equal(plane.row.state, during)
      assert.equal(plane.row.desiredState, after)
      assert.equal(plane.row.pending, true)
      assert.equal(plane.row.runnerId, 'runner')
    }
    const assertSettled = async (state) => {
      assert.equal(plane.row.state, state)
      assert.equal(plane.row.desiredState, state)
      assert.equal(plane.row.pending, false)
      assert.equal(plane.row.recoverable ?? false, false)
      assert.equal(plane.row.errorReason ?? null, null)
      assert.equal(plane.row.runnerId, 'runner')
      assert.equal((await adapter.sandboxInfo(sandbox.id)).state, state)
      assert.equal(creates.runs, 0)
    }
    return { ...plane, adapter, provider, through, assertUndecided, assertSettled }
  }

  test(`${op}: converges after 504 and runs once on the host`, async (t) => {
    const { row, sync, writes, adapter, provider, assertUndecided, assertSettled } = await requested(t, 100)
    const { promise, resolve: release } = Promise.withResolvers()
    const worker = onWorker(provider, op, (real) => promise.then(real))
    await sync()
    assertUndecided()
    await sync() // the Provider still shows the old state and refuses a second run
    assertUndecided()
    assert.equal((await adapter.sandboxInfo(row.id)).state, before)
    release()
    await delay(50)
    await sync()
    await assertSettled(after)
    assert.equal(worker.runs, 1)
    assert.equal(
      writes.some((change) => change.state === 'error'),
      false,
    )
  })

  test(`${op}: a refused connection is not a failure and the request still takes effect`, async (t) => {
    const { sync, adapter, through, assertUndecided, assertSettled } = await requested(t)
    through(await refusedAdapter())
    await sync()
    await sync()
    assertUndecided()
    through(adapter)
    await sync()
    await assertSettled(after)
  })

  test(`${op}: lasting 503 expires, then recover restores the real state`, async (t) => {
    const plane = await requested(t)
    const { row, sync, service, provider, assertUndecided, assertSettled } = plane
    let broken = true
    const worker = onWorker(provider, op, async (real) => {
      if (broken) throw workerError('HOST_WORKER_UNAVAILABLE', 503)
      return real()
    })
    for (let i = 0; i < 3; i++) await sync()
    assertUndecided()
    plane.passDeadline()
    await sync()
    assertExpired(plane)
    const { runs } = worker
    await sync()
    assert.equal(worker.runs, runs) // no automatic work after the deadline

    await service.recover(row.id, {})
    await assertSettled(before) // the request never took effect
    assert.equal(service.quotaChecks, 1)

    broken = false
    Object.assign(row, { desiredState: after, pending: true })
    await sync() // a new operation has a new deadline
    await assertSettled(after)
  })

  test(`${op}: an offline runner reaches the deadline; recover waits for work that still runs`, async (t) => {
    const plane = await requested(t, 100)
    const { row, runner, manager, sync, service, adapter, provider, through, assertUndecided, assertSettled } = plane
    const { promise, resolve: release } = Promise.withResolvers()
    const worker = onWorker(provider, op, (real) => promise.then(real))
    await sync()
    assertUndecided()
    runner.state = 'unresponsive'
    through(await refusedAdapter())
    await manager.syncOfflineKvmCreates()
    assertUndecided()
    plane.passDeadline()
    await manager.syncOfflineKvmCreates()
    assertExpired(plane)
    await assert.rejects(service.recover(row.id, {}), { status: 409 })
    assertExpired(plane)

    runner.state = 'ready'
    through(adapter)
    assert.equal((await adapter.sandboxInfo(row.id)).state, before)
    await assert.rejects(service.recover(row.id, {}), { status: 409 }) // `before` is about to change
    assertExpired(plane)
    release()
    await delay(50)
    assert.equal(worker.runs, 1)
    await service.recover(row.id, {})
    await assertSettled(after)
    assert.equal(worker.runs, 2) // recover confirms the reported state with the same, idempotent operation
  })

  test(`${op}: an unmounted instance disk is not a failure`, async (t) => {
    const plane = await requested(t)
    const { row, sync, service, adapter, through, assertUndecided, assertSettled } = plane
    const unmounted = await unmountedAdapter(t)
    through(unmounted)
    await sync()
    await sync()
    assertUndecided()
    plane.passDeadline()
    await sync()
    assertExpired(plane)
    await assert.rejects(service.recover(row.id, {}), { status: 409 })
    assertExpired(plane)
    through(adapter)
    await service.recover(row.id, {})
    await assertSettled(before)
  })

  // The Provider failed the request explicitly: ERROR at once, on the same runner.
  const assertFailed = ({ row }, code, recoverable) => {
    assert.equal(row.state, 'error')
    assert.equal(row.pending, false)
    assert.equal(row.runnerId, 'runner')
    assert.ok(row.errorReason.includes(`(${code})`), row.errorReason)
    assert.equal(row.recoverable, recoverable)
  }

  // The codes that leave the instance in its old state, as the Provider raises them for this operation.
  for (const [code, status] of op === 'stop'
    ? [['STOP_INCOMPLETE', 500]]
    : [
        ['QEMU_START_FAILED', 500],
        ['FIRMWARE_STATE_MISSING', 409],
      ]) {
    test(`${op}: ${code} fails at once, then recover restores ${before}`, async (t) => {
      const plane = await requested(t)
      const { row, sync, service, provider, assertSettled } = plane
      const worker = onWorker(provider, op, async () => {
        throw workerError(code, status)
      })
      await sync()
      assertFailed(plane, code, true)
      await sync()
      assert.equal(worker.runs, 1) // no automatic work after the failure

      await service.recover(row.id, {})
      await assertSettled(before)
      assert.equal(worker.runs, 1) // recover did not repeat the failed operation
      assert.equal(service.quotaChecks, 1)
    })
  }

  test(`${op}: PARTIAL_LAUNCH is recoverable only after the runner reports a settled state`, async (t) => {
    const plane = await requested(t)
    const { row, sync, service, adapter, locks, provider, assertSettled } = plane
    let broken = true
    const worker = onWorker(provider, op, async (real) => {
      if (!broken) return real()
      if (worker.runs === 1) for (const key of locks.keys()) if (key.endsWith('state-change')) locks.delete(key)
      throw workerError('PARTIAL_LAUNCH', 409)
    })
    await sync()
    assert.notEqual(row.state, 'error') // this sync no longer owned the row
    await sync()
    assertFailed(plane, 'PARTIAL_LAUNCH', true)

    assert.equal((await adapter.sandboxInfo(row.id)).state, 'error')
    await assert.rejects(service.recover(row.id, {}), { status: 409 })
    assertFailed(plane, 'PARTIAL_LAUNCH', true)

    broken = false
    await adapter.stopSandbox(row.id) // an operator ends the incomplete process pair on the original runner
    await service.recover(row.id, {})
    await assertSettled('stopped')
  })

  test(`${op}: a tombstone stays final`, async (t) => {
    const plane = await requested(t)
    const { row, sync, service, adapter } = plane
    await adapter.destroySandbox(row.id)
    await sync()
    assertFailed(plane, 'SANDBOX_DESTROYED', false)
    await assert.rejects(service.recover(row.id, {}), { status: 400 })
    assertFailed(plane, 'SANDBOX_DESTROYED', false)
    assert.equal((await adapter.sandboxInfo(row.id)).state, 'destroyed')
  })

  for (const [code, status] of [
    ['OWNER_MISMATCH', 409],
    ['INSTANCE_NOT_OWNED', 404],
    ['PROCESS_IDENTITY_UNCERTAIN', 409],
  ]) {
    test(`${op}: ${code} stays final`, async (t) => {
      const plane = await requested(t)
      const { row, sync, service, provider } = plane
      onWorker(provider, op, async () => {
        throw workerError(code, status)
      })
      await sync()
      assertFailed(plane, code, false)
      await assert.rejects(service.recover(row.id, {}), { status: 400 })
      assertFailed(plane, code, false)
    })
  }

  test(`${op}: recover never restores a sandbox whose owner does not match`, async (t) => {
    const plane = await requested(t)
    const { row, sync, service, adapter, provider } = plane
    onWorker(provider, op, async () => {
      throw workerError('HOST_WORKER_UNAVAILABLE', 503)
    })
    // The confirmation that recover sends is the first request to discover the mismatch.
    const confirm = onWorker(provider, op === 'stop' ? 'start' : 'stop', async () => {
      throw workerError('OWNER_MISMATCH', 409)
    })
    await sync()
    plane.passDeadline()
    await sync()
    assertExpired(plane)
    assert.equal((await adapter.sandboxInfo(row.id)).state, before)
    await assert.rejects(service.recover(row.id, {}), { status: 409 })
    assertExpired(plane)
    assert.equal(confirm.runs, 1)

    // From here on the Provider quarantines the sandbox.
    assert.equal((await adapter.sandboxInfo(row.id)).state, 'error')
    await assert.rejects(service.recover(row.id, {}), { status: 409 })
    assertExpired(plane)
    assert.equal(confirm.runs, 1)
  })

  test(`${op}: a delete accepted during recover is never overwritten with ${before}`, async (t) => {
    const plane = await requested(t)
    const { row, sync, service, adapter, provider, writes } = plane
    const code = op === 'stop' ? 'STOP_INCOMPLETE' : 'QEMU_START_FAILED'
    onWorker(provider, op, async () => {
      throw workerError(code, 500)
    })
    // Recover has read the ERROR row and waits for the runner to confirm the state that it will restore.
    const { promise, resolve: release } = Promise.withResolvers()
    const { promise: waiting, resolve: reached } = Promise.withResolvers()
    onWorker(provider, op === 'stop' ? 'start' : 'stop', (real) => {
      reached()
      return promise.then(real)
    })
    await sync()
    assertFailed(plane, code, true)
    const recovery = service.recover(row.id, {}).then(
      () => 'restored',
      (error) => error,
    )
    await Promise.race([waiting, recovery])
    await service.destroy(row.id, row.organizationId)
    const assertDeleting = () => {
      assert.equal(row.state, 'destroying')
      assert.equal(row.desiredState, 'destroyed')
      assert.equal(row.pending, true)
      assert.equal(row.runnerId, 'runner')
    }
    assertDeleting()
    const { length } = writes

    release()
    const outcome = await recovery
    assertDeleting()
    assert.equal(writes.length, length) // recover wrote nothing after the delete
    assert.match(String(outcome), /conditional update lost/)
    assert.equal(service.quotaChecks, 1) // it was refused by its last write, not earlier
    assert.equal((await adapter.sandboxInfo(row.id)).state, before)

    await sync()
    assert.equal(row.state, 'destroyed')
    assert.equal((await adapter.sandboxInfo(row.id)).state, 'destroyed')
  })
}

test('stop: recover makes a tombstone final', async (t) => {
  const { connect } = await fixture(t)
  const adapter = await connect()
  await adapter.createSandbox(sandbox, template)
  await adapter.destroySandbox(sandbox.id)
  const { row, service } = controlPlane(adapter, { state: 'error', desiredState: 'stopped', pending: false })
  row.recoverable = true
  await assert.rejects(service.recover(row.id, {}), { status: 400 })
  assert.equal(row.state, 'error')
  assert.equal(row.recoverable, false)
})

test('create: an unmounted instance disk after 504 is not a failure', async (t) => {
  const { connect, provider } = await fixture(t, 100)
  const adapter = await connect()
  const plane = controlPlane(adapter)
  const { row, deps, sync, service } = plane
  const requests = countRequests(provider)
  onWorkerCreate(provider, async (create) => {
    await delay(145)
    return create()
  })
  const unmounted = await unmountedAdapter(t)
  await sync()
  deps.runnerAdapterFactory.create = async () => unmounted
  await sync()
  assert.equal(row.state, 'unknown')
  assert.equal(row.pending, true)
  plane.passDeadline()
  await sync()
  assertExpired(plane)
  await assert.rejects(service.recover(row.id, {}), { status: 409 })
  assertExpired(plane)
  await delay(200)
  deps.runnerAdapterFactory.create = async () => adapter
  await service.recover(row.id, {})
  assert.equal(row.state, 'started')
  assert.equal(requests.POST, 1)
})

test('non-KVM start and stop keep their failure semantics', async () => {
  for (const [op, state, desiredState] of [
    ['stopSandbox', 'started', 'stopped'],
    ['startSandbox', 'stopped', 'started'],
  ]) {
    for (const [apiVersion, sandboxClass] of [
      ['0', 'container'],
      ['2', 'linux-vm'],
      ['2', 'windows'],
    ]) {
      let sent = 0
      const { row, runner, sync, locks } = controlPlane(
        {
          [op]: async () => {
            assert.equal(row.state, state) // written only after the request
            sent++
            throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
          },
        },
        { sandboxClass, state, desiredState },
      )
      runner.apiVersion = apiVersion
      await sync()
      assert.equal(sent, 1)
      assert.equal(row.state, 'error')
      assert.equal(row.recoverable, false)
      assert.equal(row.errorReason, 'refused')
      assert.equal(locks.size, 0)
    }
  }
})

test('non-KVM create keeps its failure and delete semantics', async () => {
  let creates = 0
  const { row, runner, service, sync, jobs } = controlPlane(
    {
      createSandbox: async () => {
        creates++
        throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
      },
    },
    { sandboxClass: 'windows' },
  )
  runner.apiVersion = '2'
  await sync()
  assert.equal(row.state, 'error')
  assert.equal(creates, 1)
  assert.equal(jobs.rows.size, 0)
  await service.destroy(row.id, row.organizationId)
  assert.equal(row.state, 'error')
  assert.equal(row.desiredState, 'destroyed')
})

test('review: manager requires a tombstone, not a routing or ownership 404', async (t) => {
  const { connect, provider } = await fixture(t)
  const adapter = await connect()
  await adapter.createSandbox(sandbox, template)
  const { row, deps, sync } = controlPlane(adapter, { state: 'started', desiredState: 'destroyed' })
  const wrong = new RunnerAdapterKvm()
  await wrong.init({ apiUrl: `http://127.0.0.1:${provider.port}/wrong`, apiKey: 'fixture-a' })
  for (const target of [wrong, await connect('fixture-b')]) {
    deps.runnerAdapterFactory.create = async () => target
    await sync()
    assert.equal((await adapter.sandboxInfo(row.id)).state, 'started')
    assert.equal(row.pending, true)
    assert.equal(row.runnerId, 'runner')
  }
  deps.runnerAdapterFactory.create = async () => adapter
  await sync()
  assert.equal(row.state, 'destroyed')
  assert.equal((await adapter.sandboxInfo(row.id)).state, 'destroyed')
})

test('review: service rejects KVM force before writing stop intent', async (t) => {
  const { connect } = await fixture(t)
  const { row, writes, service } = controlPlane(await connect(), { state: 'started', pending: false })
  await assert.rejects(service.stop(row.id, row.organizationId, true), { status: 400, message: /UNSUPPORTED_FIELD/ })
  assert.deepEqual(writes, [])
  assert.equal(row.desiredState, 'started')
  await service.stop(row.id, row.organizationId)
  assert.equal(row.desiredState, 'stopped')
})

test('review: extra task fields do not reach HTTP', async (t) => {
  const { connect, provider } = await fixture(t)
  const adapter = await connect()
  await adapter.createSandbox(sandbox, template)
  let count = 0
  provider.server.on('request', () => count++)
  await assert.rejects(
    adapter.execTask(sandbox.id, { task: 'git.version', extraSetting: true }),
    apiError(400, 'UNSUPPORTED_FIELD'),
  )
  assert.equal(count, 0)
})

test('review: SnapshotManager checks an ERROR template again on propagation', async (t) => {
  const { connect, provider } = await fixture(t)
  const { runner, snapshot, deps } = controlPlane(await connect())
  const entry = { runnerId: runner.id, snapshotRef: template, state: 'pulling_snapshot' }
  const saved = []
  deps.runnerService.getSnapshotRunner = async () => entry
  const manager = Object.assign(Object.create(SnapshotManager.prototype), deps, {
    runnerRepository: { find: async () => [runner] },
    snapshotRunnerRepository: { find: async () => [], save: async (value) => saved.push(value.state) },
  })
  const call = provider.worker.call.bind(provider.worker)
  let admitted = false
  provider.worker.call = async (op, ...args) => {
    const result = await call(op, ...args)
    return op === 'template_info' ? { ...result, admitted } : result
  }
  await manager.handleSnapshotRunnerStatePullingSnapshot(entry, runner)
  assert.equal(entry.state, 'error')
  admitted = true
  await manager.propagateSnapshotToRunners(snapshot, [], [runner.region])
  assert.deepEqual(saved, ['error', 'ready'])
  assert.equal(entry.errorReason, null)
})

test('non-KVM manager retains its 404 and force semantics', async () => {
  const { row, runner, service, sync } = controlPlane(
    {
      sandboxInfo: async () => {
        throw Object.assign(new Error('missing'), { statusCode: 404 })
      },
    },
    { sandboxClass: 'container', state: 'started', pending: false },
  )
  runner.apiVersion = '0'
  await service.stop(row.id, row.organizationId, true)
  assert.equal(row.desiredState, 'stopped')
  row.desiredState = 'destroyed'
  await sync()
  assert.equal(row.state, 'destroyed')
})

test('health reports a stopped host worker', async (t) => {
  const { connect, provider } = await fixture(t)
  const adapter = await connect()
  provider.worker.close()
  await assert.rejects(adapter.healthCheck(), apiError(503, 'HOST_WORKER_UNAVAILABLE'))
})

test('authenticated HTTP lifecycle, replay, ownership, capacity, tasks and tombstone', async (t) => {
  const { connect } = await fixture(t)
  const adapter = await connect()
  await adapter.healthCheck()
  const { id } = sandbox
  await adapter.createSandbox(sandbox, template, undefined, [], { ...metadata, sandboxName: sandbox.name })
  await adapter.createSandbox(sandbox, template)
  assert.equal((await adapter.sandboxInfo(id)).state, 'started')
  assert.equal((await adapter.runnerInfo()).metrics.currentCpuUsagePercentage, 100)
  await assert.rejects((await connect('fixture-b')).sandboxInfo(id), apiError(404, 'SANDBOX_NOT_FOUND'))
  await assert.rejects(
    adapter.createSandbox({ ...sandbox, cpu: 2 }, template),
    apiError(409, 'IDEMPOTENCY_KEY_CONFLICT'),
  )
  await assert.rejects(adapter.createSandbox({ ...sandbox, id: 'full' }, template), apiError(507, 'CAPACITY_EXHAUSTED'))

  const task = { task: 'git.version', timeoutSeconds: 10, actorRef: 'actor', idempotencyKey: 'first' }
  const result = await adapter.execTask(id, task)
  assert.equal(result.status, 'completed')
  assert.equal(result.simulated, true)
  assert.equal(result.truncated, false)
  assert.equal(result.exitCode, 0)
  assert.match(result.stdout, /git version/)
  assert.deepEqual(await adapter.execTask(id, task), result)
  assert.deepEqual(await adapter.getTaskStatus(id, result.taskId), result)
  await assert.rejects(
    adapter.execTask(id, { ...task, task: 'identity.all' }),
    apiError(409, 'IDEMPOTENCY_KEY_CONFLICT'),
  )
  await assert.rejects(adapter.getTaskStatus(id, 'missing'), apiError(404, 'TASK_NOT_FOUND'))
  const rejected = await adapter.execTask(id, { task: 'not-allowed' })
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.refused, 'TASK_NOT_ALLOWED')
  assert.deepEqual(await adapter.getTaskStatus(id, rejected.taskId), rejected)

  await adapter.stopSandbox(id)
  assert.equal((await adapter.sandboxInfo(id)).state, 'stopped')
  await assert.rejects(adapter.execTask(id, { task: 'git.version' }), apiError(409, 'SANDBOX_NOT_STARTED'))
  const { metrics } = await adapter.runnerInfo()
  assert.equal(metrics.currentStartedSandboxes, 0)
  assert.equal(metrics.currentCpuUsagePercentage, 100)
  await adapter.startSandbox(id, 'unused', metadata)
  assert.equal((await adapter.sandboxInfo(id)).state, 'started')
  await adapter.destroySandbox(id)
  await adapter.destroySandbox(id)
  assert.equal((await adapter.sandboxInfo(id)).state, 'destroyed')
  assert.equal((await adapter.runnerInfo()).metrics.currentCpuUsagePercentage, 0)
})

test('template identity, admission errors and Bearer failures', async (t) => {
  const { connect } = await fixture(t)
  const adapter = await connect()
  await assert.rejects((await connect('invalid')).healthCheck(), apiError(401, 'UNAUTHORIZED'))
  await assert.rejects(adapter.sandboxInfo('missing'), apiError(404, 'SANDBOX_NOT_FOUND'))
  assert.equal(await adapter.snapshotExists(template), true)
  assert.equal(await adapter.snapshotExists('different'), false)
  await assert.rejects(adapter.getSnapshotInfo('different'), { name: 'SnapshotStateError' })
  await assert.rejects(adapter.createSandbox(sandbox, 'different'), apiError(400, 'UNSUPPORTED_TEMPLATE'))
  for (const extra of [{ cpu: 5 }, { mem: 5 }, { disk: 21 }, { gpu: 1 }]) {
    await assert.rejects(
      adapter.createSandbox({ ...sandbox, ...extra }, template),
      apiError(400, 'RESOURCE_LIMIT_EXCEEDED'),
    )
  }
  await assert.rejects(adapter.createSandbox({ ...sandbox, mem: 0 }, template), apiError(400, 'INVALID_REQUEST'))
  assert.equal((await adapter.runnerInfo()).metrics.currentCpuUsagePercentage, 0)
})
