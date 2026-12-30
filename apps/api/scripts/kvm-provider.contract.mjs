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
require('ts-node').register({
  project: fileURLToPath(new URL('../tsconfig.spec.json', import.meta.url)),
  transpileOnly: true,
})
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

async function fixture(t) {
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
