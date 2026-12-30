/*
 * Copyright 2025 Daytona Platforms Inc.
 * SPDX-License-Identifier: AGPL-3.0
 */

import * as http from 'http'
import { AddressInfo } from 'net'
import { BadRequestException, NotImplementedException } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import { RunnerAdapterFactory } from './runnerAdapter'
import { KVM_RUNNER_API_VERSION, RunnerAdapterKvm } from './runnerAdapter.kvm'
import { RunnerAdapterV0 } from './runnerAdapter.v0'
import { RunnerAdapterV2 } from './runnerAdapter.v2'
import { RunnerService } from '../services/runner.service'
import { Runner } from '../entities/runner.entity'
import { Sandbox } from '../entities/sandbox.entity'
import { SandboxClass } from '../enums/sandbox-class.enum'
import { SandboxState } from '../enums/sandbox-state.enum'
import { RunnerApiError } from '../errors/runner-api-error'
import { SnapshotManager } from '../managers/snapshot.manager'
import { SnapshotRunner } from '../entities/snapshot-runner.entity'
import { SnapshotRunnerState } from '../enums/snapshot-runner-state.enum'

interface MockSandboxRecord {
  id: string
  instanceId: string
  state: string
}

interface MockTaskRecord {
  taskId: string
  status: string
  exitCode?: number
  stdout?: string
  stderr?: string
  refused?: string
}

const ALLOWED_TASK_REQ_KEYS = new Set(['task', 'params', 'timeoutSeconds'])

/**
 * In-process mock server aligned with weesandbox-kvm-provider/server.mjs and host/user_tasks.py:
 * - GET /v1/health is unauthenticated and returns { status, version, backend }.
 * - All other /v1/* routes require Authorization: Bearer <apiKey> and return 401 { code, message } on mismatch.
 * - Sandbox & task responses use flat JSON envelopes matching server.mjs.
 * - POST /v1/sandboxes supports Idempotency-Key deduplication.
 * - POST /v1/sandboxes/:id/tasks strips actorRef and strictly validates { task, params?, timeoutSeconds? }.
 */
function createMockKvmProviderServer(expectedApiKey: string) {
  const sandboxes = new Map<string, MockSandboxRecord>()
  const tasks = new Map<string, MockTaskRecord>()
  const idempotency = new Map<string, { status: number; body: unknown }>()
  const requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: any }> = []
  let healthy = true

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      let parsedBody: any = undefined
      if (rawBody) {
        try {
          parsedBody = JSON.parse(rawBody)
        } catch {
          parsedBody = rawBody
        }
      }

      const method = req.method ?? 'GET'
      const url = req.url ?? '/'
      requests.push({ method, url, headers: req.headers, body: parsedBody })

      const sendJson = (statusCode: number, payload: unknown) => {
        res.statusCode = statusCode
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(payload))
      }

      // Unauthenticated health probe (matches server.mjs)
      if (method === 'GET' && url === '/v1/health') {
        return sendJson(200, { status: healthy ? 'ok' : 'degraded', version: '1.0.0-p0', backend: 'stub' })
      }

      // Service-to-service Bearer auth using Runner.apiKey (matches server.mjs)
      if (req.headers.authorization !== `Bearer ${expectedApiKey}`) {
        return sendJson(401, { code: 'UNAUTHORIZED', message: 'missing or invalid runner credentials' })
      }

      if (method === 'GET' && url === '/v1/info') {
        const active = [...sandboxes.values()].filter((s) => s.state !== 'destroyed').length
        return sendJson(200, {
          version: '1.0.0-p0',
          backend: 'stub',
          poolId: 'kvm-pool-default',
          maxSlots: 4,
          activeSlots: active,
          freeSlots: Math.max(0, 4 - active),
        })
      }

      if (method === 'GET' && url === '/v1/templates') {
        return sendJson(200, {
          items: [
            { id: 'win11-kvm-sealed-v3', os: 'windows', admitted: true },
            { id: 'not-admitted', os: 'windows', admitted: false },
          ],
        })
      }

      if (method === 'POST' && url === '/v1/sandboxes') {
        if (Object.keys(parsedBody).some((key) => !['id', 'template', 'cpu', 'memory', 'disk', 'gpu'].includes(key))) {
          return sendJson(400, { code: 'UNSUPPORTED_FIELD' })
        }
        const idemKey = req.headers['idempotency-key']
        const scopedKey = typeof idemKey === 'string' && idemKey ? `create:${idemKey}` : null
        if (scopedKey && idempotency.has(scopedKey)) {
          const prev = idempotency.get(scopedKey)!
          return sendJson(prev.status, prev.body)
        }

        if (sandboxes.has(parsedBody.id)) {
          return sendJson(409, { code: 'SANDBOX_EXISTS', message: 'sandbox already exists' })
        }

        const record: MockSandboxRecord = {
          id: parsedBody.id,
          instanceId: `inst-${parsedBody.id}`,
          state: 'started',
        }
        sandboxes.set(record.id, record)
        if (scopedKey) {
          idempotency.set(scopedKey, { status: 201, body: record })
        }
        return sendJson(201, record)
      }

      const sandboxMatch = url.match(/^\/v1\/sandboxes\/([^/]+)$/)
      if (sandboxMatch) {
        const id = decodeURIComponent(sandboxMatch[1])
        const record = sandboxes.get(id)
        if (!record) {
          return sendJson(404, { code: 'SANDBOX_NOT_FOUND', message: 'sandbox not found' })
        }
        if (method === 'GET') {
          return sendJson(200, record)
        }
        if (method === 'DELETE') {
          record.state = 'destroyed'
          return sendJson(200, record)
        }
      }

      const actionMatch = url.match(/^\/v1\/sandboxes\/([^/]+)\/(start|stop)$/)
      if (actionMatch && method === 'POST') {
        const id = decodeURIComponent(actionMatch[1])
        const action = actionMatch[2]
        const record = sandboxes.get(id)
        if (!record) {
          return sendJson(404, { code: 'SANDBOX_NOT_FOUND', message: 'sandbox not found' })
        }
        if (action === 'start') {
          record.state = 'started'
          return sendJson(200, record)
        }
        if (action === 'stop') {
          record.state = 'stopped'
          return sendJson(200, record)
        }
      }

      const taskCreateMatch = url.match(/^\/v1\/sandboxes\/([^/]+)\/tasks$/)
      if (taskCreateMatch && method === 'POST') {
        const id = decodeURIComponent(taskCreateMatch[1])
        const record = sandboxes.get(id)
        if (!record) {
          return sendJson(404, { code: 'SANDBOX_NOT_FOUND', message: 'sandbox not found' })
        }
        if (record.state !== 'started') {
          return sendJson(409, { code: 'SANDBOX_NOT_STARTED', message: 'sandbox must be started to run tasks' })
        }

        const { actorRef: _actorRef, ...taskReq } = parsedBody ?? {}
        const extraKeys = Object.keys(taskReq).filter((k) => !ALLOWED_TASK_REQ_KEYS.has(k))
        const taskId = `t${tasks.size + 1}`

        if (extraKeys.length > 0) {
          const refusedRecord: MockTaskRecord = {
            taskId,
            status: 'rejected',
            refused: 'TASK_PARAMS_INVALID',
          }
          tasks.set(taskId, refusedRecord)
          return sendJson(200, refusedRecord)
        }

        if (taskReq.task === 'disallowed.cmd') {
          const refusedRecord: MockTaskRecord = {
            taskId,
            status: 'rejected',
            refused: 'TASK_NOT_ALLOWED',
          }
          tasks.set(taskId, refusedRecord)
          return sendJson(200, refusedRecord)
        }

        const taskRecord: MockTaskRecord = {
          taskId,
          status: 'completed',
          exitCode: 0,
          stdout: `executed:${taskReq.task}`,
          stderr: '',
        }
        tasks.set(taskId, taskRecord)
        return sendJson(200, taskRecord)
      }

      const taskGetMatch = url.match(/^\/v1\/sandboxes\/([^/]+)\/tasks\/([^/]+)$/)
      if (taskGetMatch && method === 'GET') {
        const taskId = decodeURIComponent(taskGetMatch[2])
        const taskRecord = tasks.get(taskId)
        if (!taskRecord) {
          return sendJson(404, { code: 'TASK_NOT_FOUND', message: 'task not found' })
        }
        return sendJson(200, taskRecord)
      }

      return sendJson(404, { code: 'NOT_FOUND', message: 'route not found' })
    })
  })

  return {
    server,
    sandboxes,
    tasks,
    idempotency,
    requests,
    setHealthy: (value: boolean) => {
      healthy = value
    },
  }
}

describe('RunnerAdapterKvm & RunnerAdapterFactory', () => {
  const apiKey = 'kvm-runner-secret-key'
  let mockProvider: ReturnType<typeof createMockKvmProviderServer>
  let baseUrl: string

  beforeAll(async () => {
    mockProvider = createMockKvmProviderServer(apiKey)
    await new Promise<void>((resolve) => {
      mockProvider.server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = mockProvider.server.address() as AddressInfo
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      mockProvider.server.close((err) => (err ? reject(err) : resolve()))
    })
  })

  beforeEach(() => {
    mockProvider.sandboxes.clear()
    mockProvider.tasks.clear()
    mockProvider.idempotency.clear()
    mockProvider.requests.length = 0
    mockProvider.setHealthy(true)
  })

  function makeKvmRunner(overrides: Partial<Runner> = {}): Runner {
    const runner = new Runner({
      region: 'us',
      name: 'kvm-win-01',
      apiKey,
      apiVersion: KVM_RUNNER_API_VERSION,
      apiUrl: baseUrl,
      sandboxClass: SandboxClass.WINDOWS,
      cpu: 16,
      memoryGiB: 64,
      diskGiB: 500,
    })
    return Object.assign(runner, overrides)
  }

  function makeSandbox(overrides: Partial<Sandbox> = {}): Sandbox {
    return Object.assign(new Sandbox(), {
      id: 'sbx-win-001',
      name: 'win-dev-1',
      organizationId: 'org-1',
      cpu: 4,
      mem: 4,
      disk: 20,
      env: {},
      sandboxClass: SandboxClass.WINDOWS,
      ...overrides,
    })
  }

  describe('Runner entity & RunnerAdapterFactory routing', () => {
    it('validates apiUrl and defaults proxyUrl for kvm-v1 runners', () => {
      const runner = makeKvmRunner()
      expect(runner.apiVersion).toBe('kvm-v1')
      expect(runner.sandboxClass).toBe(SandboxClass.WINDOWS)
      expect(runner.proxyUrl).toBe(baseUrl)

      expect(
        () =>
          new Runner({
            region: 'us',
            name: 'kvm-missing-url',
            apiKey,
            apiVersion: KVM_RUNNER_API_VERSION,
          }),
      ).toThrow('API URL is required for runner version kvm-v1')
    })

    it('routes kvm-v1 to RunnerAdapterKvm while preserving v0 and v2 paths', async () => {
      const v0Adapter = { init: jest.fn().mockResolvedValue(undefined) }
      const v2Adapter = { init: jest.fn().mockResolvedValue(undefined) }
      const kvmAdapter = new RunnerAdapterKvm()

      const moduleRef = {
        create: jest.fn(async (cls: unknown) => {
          if (cls === RunnerAdapterV0) return v0Adapter
          if (cls === RunnerAdapterV2) return v2Adapter
          if (cls === RunnerAdapterKvm) return kvmAdapter
          throw new Error(`Unexpected adapter class: ${String(cls)}`)
        }),
      } as unknown as ModuleRef

      const factory = new RunnerAdapterFactory(moduleRef)

      const v0Runner = new Runner({
        region: 'us',
        name: 'linux-v0',
        apiKey: 'v0-key',
        apiVersion: '0',
        apiUrl: 'http://127.0.0.1:9000',
      })
      const createdV0 = await factory.create(v0Runner)
      expect(createdV0).toBe(v0Adapter)
      expect(v0Adapter.init).toHaveBeenCalledWith(v0Runner)

      const v2Runner = new Runner({
        region: 'us',
        name: 'linux-v2',
        apiKey: 'v2-key',
        apiVersion: '2',
      })
      const createdV2 = await factory.create(v2Runner)
      expect(createdV2).toBe(v2Adapter)
      expect(v2Adapter.init).toHaveBeenCalledWith(v2Runner)

      const kvmRunner = makeKvmRunner()
      const createdKvm = await factory.create(kvmRunner)
      expect(createdKvm).toBe(kvmAdapter)

      const unknownRunner = Object.assign(makeKvmRunner(), { apiVersion: 'kvm-v99' })
      await expect(factory.create(unknownRunner)).rejects.toThrow('Unsupported runner version: kvm-v99')
    })
  })

  describe('Mock KVM Provider lifecycle integration', () => {
    it('covers healthCheck, runnerInfo, create (with Idempotency-Key), status, exec, stop, start, and delete', async () => {
      const adapter = new RunnerAdapterKvm()
      await adapter.init(makeKvmRunner())

      // 1. Health & Info (verifies synthesized metrics from maxSlots/activeSlots/freeSlots)
      await expect(adapter.healthCheck()).resolves.toBeUndefined()
      const info = await adapter.runnerInfo()
      expect(info.appVersion).toBe('1.0.0-p0')
      expect(info.metrics).toMatchObject({
        currentCpuUsagePercentage: 0,
        currentMemoryUsagePercentage: 0,
        currentDiskUsagePercentage: 0,
        currentStartedSandboxes: 0,
      })

      // 2. Create sandbox (and verify Idempotency-Key header allows safe retry)
      const sandbox = makeSandbox()
      await expect(
        adapter.createSandbox(sandbox, 'win11-kvm-sealed-v3', undefined, undefined, {
          organizationId: sandbox.organizationId,
          organizationName: 'example',
          sandboxName: sandbox.name,
          limitNetworkEgress: 'false',
        }),
      ).resolves.toBeUndefined()
      const createReq = mockProvider.requests.find((r) => r.method === 'POST' && r.url === '/v1/sandboxes')
      expect(createReq?.headers['idempotency-key']).toBe(sandbox.id)
      expect(createReq?.body).toEqual({
        id: sandbox.id,
        template: 'win11-kvm-sealed-v3',
        cpu: 4,
        memory: 4,
        disk: 20,
        gpu: 0,
      })

      // Retrying createSandbox with the same sandbox.id succeeds idempotently instead of 409
      await expect(adapter.createSandbox(sandbox, 'win11-kvm-sealed-v3')).resolves.toBeUndefined()

      // 3. Status (sandboxInfo)
      const runningInfo = await adapter.sandboxInfo(sandbox.id)
      expect(runningInfo.state).toBe(SandboxState.STARTED)

      // 4. Exec task using strict { task, params, timeoutSeconds, actorRef } contract + getTaskStatus
      const execRes = await adapter.execTask(sandbox.id, {
        task: 'git.log',
        params: { repo: 'demo-repo', count: 5 },
        timeoutSeconds: 60,
        actorRef: 'user:alice',
        idempotencyKey: 'idem-001',
      })
      expect(execRes.status).toBe('completed')
      expect(execRes.exitCode).toBe(0)
      expect(execRes.stdout).toBe('executed:git.log')
      expect(execRes.refused).toBeUndefined()
      expect(execRes.taskId).toBeDefined()

      const taskReq = mockProvider.requests.find(
        (r) => r.method === 'POST' && r.url === `/v1/sandboxes/${sandbox.id}/tasks`,
      )
      expect(taskReq?.headers['idempotency-key']).toBe('idem-001')
      expect(taskReq?.body).toEqual({
        task: 'git.log',
        params: { repo: 'demo-repo', count: 5 },
        timeoutSeconds: 60,
        actorRef: 'user:alice',
      })

      const taskStatus = await adapter.getTaskStatus(sandbox.id, execRes.taskId!)
      expect(taskStatus.taskId).toBe(execRes.taskId)
      expect(taskStatus.status).toBe('completed')

      // 5. Refused task preserves refused code and rejected status
      const refusedRes = await adapter.execTask(sandbox.id, {
        task: 'disallowed.cmd',
        actorRef: 'user:alice',
      })
      expect(refusedRes.status).toBe('rejected')
      expect(refusedRes.refused).toBe('TASK_NOT_ALLOWED')
      const refusedStatus = await adapter.getTaskStatus(sandbox.id, refusedRes.taskId!)
      expect(refusedStatus.refused).toBe('TASK_NOT_ALLOWED')

      // 6. Stop sandbox
      await adapter.stopSandbox(sandbox.id, false)
      expect(mockProvider.requests.at(-1)?.body).toBeUndefined()
      const stoppedInfo = await adapter.sandboxInfo(sandbox.id)
      expect(stoppedInfo.state).toBe(SandboxState.STOPPED)

      // 7. Start sandbox
      await expect(adapter.startSandbox(sandbox.id, 'unused', { limitNetworkEgress: 'false' })).resolves.toBeUndefined()
      expect(mockProvider.requests.at(-1)?.body).toBeUndefined()
      const restartedInfo = await adapter.sandboxInfo(sandbox.id)
      expect(restartedInfo.state).toBe(SandboxState.STARTED)

      // 8. Delete sandbox (server.mjs marks state as 'destroyed' and returns publicView)
      await adapter.destroySandbox(sandbox.id)
      const destroyedInfo = await adapter.sandboxInfo(sandbox.id)
      expect(destroyedInfo.state).toBe(SandboxState.DESTROYED)
    })

    it('rejects healthCheck and authenticated endpoints when Runner.apiKey does not match', async () => {
      const adapter = new RunnerAdapterKvm()
      await adapter.init(makeKvmRunner({ apiKey: 'wrong-key' }))

      // healthCheck verifies both /v1/health and authenticated /v1/info
      await expect(adapter.healthCheck()).rejects.toMatchObject({
        name: 'RunnerApiError',
        statusCode: 401,
        code: 'UNAUTHORIZED',
      })

      // Authenticated endpoints reject with 401 UNAUTHORIZED
      await expect(adapter.runnerInfo()).rejects.toMatchObject({
        name: 'RunnerApiError',
        statusCode: 401,
        code: 'UNAUTHORIZED',
      })
      await expect(adapter.sandboxInfo('sbx-win-001')).rejects.toThrow(RunnerApiError)
    })

    it('rejects unsupported options before contacting the provider or booting the guest', async () => {
      const adapter = new RunnerAdapterKvm()
      await adapter.init(makeKvmRunner())

      // Reject non-windows sandboxClass
      const linuxSandbox = makeSandbox({ id: 'sbx-linux-bad', sandboxClass: SandboxClass.CONTAINER })
      await expect(adapter.createSandbox(linuxSandbox, 'ubuntu')).rejects.toThrow(
        'KVM runner (kvm-v1) only supports sandboxClass "windows"',
      )

      const sb = makeSandbox()
      const ref = 'win11-kvm-sealed-v3'
      const unsupported = { statusCode: 400, code: 'UNSUPPORTED_FIELD' }
      for (const extra of [
        { env: { FOO: 'bar' } },
        { networkBlockAll: true },
        { public: true },
        { linkedSandboxId: 'other' },
        { osUser: 'custom' },
      ]) {
        await expect(adapter.createSandbox(makeSandbox(extra), ref)).rejects.toMatchObject(unsupported)
      }
      for (const metadata of [{ limitNetworkEgress: 'true' }, { owner: 'qa' }, { organizationId: 'wrong' }]) {
        await expect(adapter.createSandbox(sb, ref, undefined, [], metadata)).rejects.toMatchObject(unsupported)
      }
      await expect(adapter.createSandbox(sb, ' ')).rejects.toMatchObject({ code: 'UNSUPPORTED_TEMPLATE' })
      await expect(adapter.createSandbox(sb, ref, undefined, ['run'])).rejects.toMatchObject(unsupported)
      await expect(adapter.createSandbox(sb, ref, undefined, [], undefined, undefined, true)).rejects.toMatchObject(
        unsupported,
      )
      await expect(adapter.startSandbox(sb.id, 'unused', undefined, true)).rejects.toMatchObject(unsupported)
      await expect(adapter.startSandbox(sb.id, 'unused', { volumes: '[]' })).rejects.toMatchObject(unsupported)
      await expect(adapter.stopSandbox(sb.id, true)).rejects.toMatchObject(unsupported)
      const taskWithUnknownField = { task: 'git.version', extraSetting: true }
      await expect(adapter.execTask(sb.id, taskWithUnknownField)).rejects.toMatchObject(unsupported)
      expect(mockProvider.requests).toHaveLength(0)
    })

    it('scales synthesized metrics to 100% when all KVM slots are occupied', async () => {
      const adapter = new RunnerAdapterKvm()
      await adapter.init(makeKvmRunner())

      for (let i = 1; i <= 4; i++) {
        await adapter.createSandbox(makeSandbox({ id: `sbx-slot-${i}` }), 'win11-kvm-sealed-v3')
      }
      const fullInfo = await adapter.runnerInfo()
      expect(fullInfo.metrics).toMatchObject({
        currentCpuUsagePercentage: 100,
        currentMemoryUsagePercentage: 100,
        currentDiskUsagePercentage: 100,
        currentAllocatedCpu: 16,
        currentAllocatedMemoryGiB: 64,
        currentAllocatedDiskGiB: 500,
        currentStartedSandboxes: 4,
      })
    })

    it('throws when healthCheck reports unhealthy status', async () => {
      mockProvider.setHealthy(false)
      const adapter = new RunnerAdapterKvm()
      await adapter.init(makeKvmRunner())

      await expect(adapter.healthCheck()).rejects.toThrow('KVM runner is not healthy')
    })
  })

  describe('Sealed templates & unsupported operations', () => {
    it('only reports an exact, admitted Windows template as available', async () => {
      const adapter = new RunnerAdapterKvm()
      await adapter.init(makeKvmRunner())

      await expect(adapter.pullSnapshot('win11-kvm-sealed-v3')).resolves.toBeUndefined()
      await expect(adapter.snapshotExists('win11-kvm-sealed-v3')).resolves.toBe(true)
      await expect(adapter.snapshotExists('not-admitted')).resolves.toBe(false)
      await expect(adapter.pullSnapshot('other')).rejects.toMatchObject({ name: 'SnapshotStateError' })
      await expect(adapter.getSnapshotInfo('not-admitted')).rejects.toMatchObject({ name: 'SnapshotStateError' })
      await expect(adapter.getSnapshotInfo('win11-kvm-sealed-v3')).resolves.toMatchObject({
        name: 'win11-kvm-sealed-v3',
      })
    })

    it.each([
      ['win11-kvm-sealed-v3', SnapshotRunnerState.READY],
      ['not-admitted', SnapshotRunnerState.ERROR],
    ] as const)('checks %s before saving the snapshot runner state', async (snapshotRef, state) => {
      const runner = makeKvmRunner()
      const adapter = new RunnerAdapterKvm()
      await adapter.init(runner)
      const save = jest.fn()
      const manager = Object.assign(Object.create(SnapshotManager.prototype), {
        runnerAdapterFactory: { create: async () => adapter },
        snapshotRunnerRepository: { save },
      }) as SnapshotManager
      await manager.handleSnapshotRunnerStatePullingSnapshot({ snapshotRef } as SnapshotRunner, runner)
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ snapshotRef, state }))
    })

    it('throws NotImplementedException for unsupported container/snapshot operations', async () => {
      const adapter = new RunnerAdapterKvm()
      await adapter.init(makeKvmRunner())
      const sandbox = makeSandbox()

      await expect(adapter.createBackup(sandbox, 'snap-1')).rejects.toThrow(NotImplementedException)
      await expect(adapter.removeSnapshot('snap-1')).rejects.toThrow(NotImplementedException)
      await expect(adapter.buildSnapshot({} as any)).rejects.toThrow(NotImplementedException)
      await expect(adapter.inspectSnapshotInRegistry('snap-1')).rejects.toThrow(NotImplementedException)
      await expect(adapter.updateNetworkSettings(sandbox.id, true)).rejects.toThrow(NotImplementedException)
      await expect(adapter.forkSandbox(sandbox.id, 'sbx-2')).rejects.toThrow(NotImplementedException)
      await expect(adapter.createSnapshotFromSandbox(sandbox.id, 'snap-1', 'org-1')).rejects.toThrow(
        NotImplementedException,
      )
      await expect(adapter.recoverSandbox(sandbox)).rejects.toThrow(NotImplementedException)
      await expect(adapter.resizeSandbox(sandbox.id, 8, 16, 100)).rejects.toThrow(NotImplementedException)
    })
  })

  describe('KVM runner registration & availabilityScore scheduling', () => {
    function makeRunnerService(): RunnerService {
      const configValues: Record<string, unknown> = {
        'runnerScore.thresholds.availability': 10,
        'runnerScore.weights.cpuUsage': 0.2,
        'runnerScore.weights.memoryUsage': 0.2,
        'runnerScore.weights.diskUsage': 0.15,
        'runnerScore.weights.allocatedCpu': 0.15,
        'runnerScore.weights.allocatedMemory': 0.15,
        'runnerScore.weights.allocatedDisk': 0.1,
        'runnerScore.weights.startedSandboxes': 0.05,
        'runnerScore.targetValues.optimal.cpu': 0,
        'runnerScore.targetValues.optimal.memory': 0,
        'runnerScore.targetValues.optimal.disk': 0,
        'runnerScore.targetValues.optimal.allocCpu': 0,
        'runnerScore.targetValues.optimal.allocMem': 0,
        'runnerScore.targetValues.optimal.allocDisk': 0,
        'runnerScore.targetValues.optimal.startedSandboxes': 0,
        'runnerScore.targetValues.critical.cpu': 100,
        'runnerScore.targetValues.critical.memory': 100,
        'runnerScore.targetValues.critical.disk': 100,
        'runnerScore.targetValues.critical.allocCpu': 100,
        'runnerScore.targetValues.critical.allocMem': 100,
        'runnerScore.targetValues.critical.allocDisk': 100,
        'runnerScore.targetValues.critical.startedSandboxes': 100,
        'runnerScore.penalty.thresholds.cpu': 90,
        'runnerScore.penalty.thresholds.cpuLoadAvg': 10,
        'runnerScore.penalty.thresholds.memory': 90,
        'runnerScore.penalty.thresholds.disk': 90,
        'runnerScore.penalty.exponents.cpu': 0.2,
        'runnerScore.penalty.exponents.cpuLoadAvg': 0.2,
        'runnerScore.penalty.exponents.memory': 0.2,
        'runnerScore.penalty.exponents.disk': 0.2,
      }
      const mockConfig = { getOrThrow: jest.fn((key: string) => configValues[key]) }
      const mockRepo = { save: jest.fn(async (r: Runner) => r) }
      const service = new RunnerService(
        mockRepo as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        mockConfig as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      )
      return service
    }

    it('rejects kvm-v1 registration with non-positive capacity or non-windows sandboxClass', async () => {
      const service = makeRunnerService()

      await expect(
        service.create({
          apiVersion: 'kvm-v1',
          regionId: 'us',
          name: 'kvm-bad-class',
          apiUrl: baseUrl,
          cpu: 16,
          memoryGiB: 64,
          diskGiB: 500,
          sandboxClass: SandboxClass.CONTAINER,
        }),
      ).rejects.toThrow(BadRequestException)

      await expect(
        service.create({
          apiVersion: 'kvm-v1',
          regionId: 'us',
          name: 'kvm-zero-cpu',
          apiUrl: baseUrl,
          cpu: 0,
          memoryGiB: 64,
          diskGiB: 500,
          sandboxClass: SandboxClass.WINDOWS,
        }),
      ).rejects.toThrow(BadRequestException)
    })

    it('scores idle KVM runner above threshold, drops score when full, and guards against zero capacity NaN', () => {
      const service = makeRunnerService() as any

      const idleScore = service.calculateAvailabilityScore('kvm-1', {
        cpuLoadAverage: 0,
        cpuUsage: 0,
        memoryUsage: 0,
        diskUsage: 0,
        allocatedCpu: 0,
        allocatedMemoryGiB: 0,
        allocatedDiskGiB: 0,
        runnerCpu: 16,
        runnerMemoryGiB: 64,
        runnerDiskGiB: 500,
        startedSandboxes: 0,
      })
      expect(Number.isFinite(idleScore)).toBe(true)
      expect(idleScore).toBeGreaterThanOrEqual(10)

      const fullScore = service.calculateAvailabilityScore('kvm-1', {
        cpuLoadAverage: 0,
        cpuUsage: 100,
        memoryUsage: 100,
        diskUsage: 100,
        allocatedCpu: 16,
        allocatedMemoryGiB: 64,
        allocatedDiskGiB: 500,
        runnerCpu: 16,
        runnerMemoryGiB: 64,
        runnerDiskGiB: 500,
        startedSandboxes: 4,
      })
      expect(Number.isFinite(fullScore)).toBe(true)
      expect(fullScore).toBeLessThan(idleScore)

      const zeroCapScore = service.calculateAvailabilityScore('kvm-1', {
        cpuLoadAverage: 0,
        cpuUsage: 0,
        memoryUsage: 0,
        diskUsage: 0,
        allocatedCpu: 0,
        allocatedMemoryGiB: 0,
        allocatedDiskGiB: 0,
        runnerCpu: 0,
        runnerMemoryGiB: 0,
        runnerDiskGiB: 0,
        startedSandboxes: 0,
      })
      expect(zeroCapScore).toBe(0)
    })
  })
})
