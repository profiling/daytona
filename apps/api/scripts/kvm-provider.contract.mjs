/*
 * Copyright 2025 Daytona Platforms Inc.
 * SPDX-License-Identifier: AGPL-3.0
 */

// Run explicitly with a trusted local checkout. No external URL or host configuration is used.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const { config } = require('ts-node').register({
  project: fileURLToPath(new URL('../tsconfig.spec.json', import.meta.url)),
  transpileOnly: true,
})
require('tsconfig-paths').register({ baseUrl: config.options.baseUrl, paths: config.options.paths })
const { SandboxManager } = require('../src/sandbox/managers/sandbox.manager.ts')
const { SandboxStartAction } = require('../src/sandbox/managers/sandbox-actions/sandbox-start.action.ts')
const { SandboxDestroyAction } = require('../src/sandbox/managers/sandbox-actions/sandbox-destroy.action.ts')
const { SandboxService } = require('../src/sandbox/services/sandbox.service.ts')
const { SnapshotManager } = require('../src/sandbox/managers/snapshot.manager.ts')
const { Sandbox } = require('../src/sandbox/entities/sandbox.entity.ts')
const { RunnerAdapterKvm } = require('../src/sandbox/runner-adapter/runnerAdapter.kvm.ts')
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
  let lock
  const writes = []
  const update = async (id, { updateData }) => {
    assert.equal(id, row.id)
    writes.push(updateData)
    Object.assign(row, updateData).enforceInvariants()
    return row
  }
  const deps = {
    logger: { error: () => undefined, warn: () => undefined, debug: () => undefined },
    sandboxRepository: { findOneOrFail: async () => row, update, updateWhere: update },
    redisLockProvider: {
      lock: async (_, __, code) => {
        lock = code
        return true
      },
      getCode: async () => lock,
      unlock: async () => {
        lock = null
      },
    },
    runnerService: {
      findOneOrFail: async (id) => {
        assert.equal(id, runner.id)
        return runner
      },
      getRunnerApiVersion: async () => runner.apiVersion,
    },
    runnerAdapterFactory: {
      create: async (target) => {
        assert.equal(target, runner)
        return adapter
      },
    },
    snapshotService: { getSnapshotByName: async () => snapshot },
    organizationService: { findOne: async () => ({}) },
    sandboxActivityService: { getLastActivityAt: async () => new Date() },
    configService: { get: () => undefined },
  }
  const manager = Object.assign(Object.create(SandboxManager.prototype), deps, {
    sandboxStartAction: Object.assign(Object.create(SandboxStartAction.prototype), deps),
    sandboxDestroyAction: Object.assign(Object.create(SandboxDestroyAction.prototype), deps),
  })
  const service = Object.assign(Object.create(SandboxService.prototype), deps, {
    findOneByIdOrName: async () => row,
    eventEmitter: { emit: () => true },
  })
  return { row, runner, snapshot, deps, writes, service, sync: () => manager.syncInstanceState(row.id) }
}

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
  assert.deepEqual(statuses, [504, 201])
  assert.equal(row.runnerId, 'runner')
  assert.equal(
    writes.some((change) => change.state === 'error'),
    false,
  )
  assert.equal(creates, 1)
  assert.ok(keys.length >= 2 && keys.every((key) => key === row.id))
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
