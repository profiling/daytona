/*
 * Copyright 2025 Daytona Platforms Inc.
 * SPDX-License-Identifier: AGPL-3.0
 */

import axios, { AxiosError, AxiosInstance } from 'axios'
import axiosDebug from 'axios-debug-log'
import axiosRetry from 'axios-retry'

import { Injectable, Logger, NotImplementedException } from '@nestjs/common'
import {
  CreateSandboxSnapshotResult,
  RunnerAdapter,
  RunnerInfo,
  RunnerSandboxInfo,
  RunnerSnapshotInfo,
  SnapshotDigestResponse,
  StartSandboxResponse,
} from './runnerAdapter'
import { Runner } from '../entities/runner.entity'
import { Sandbox } from '../entities/sandbox.entity'
import { BuildInfo } from '../entities/build-info.entity'
import { DockerRegistry } from '../../docker-registry/entities/docker-registry.entity'
import { SandboxState } from '../enums/sandbox-state.enum'
import { SandboxClass } from '../enums/sandbox-class.enum'
import { BackupState } from '../enums/backup-state.enum'
import { RunnerApiError } from '../errors/runner-api-error'
import { SnapshotStateError } from '../errors/snapshot-state-error'

const isDebugEnabled = process.env.DEBUG === 'true'

// Network error codes that should trigger a retry
const RETRYABLE_NETWORK_ERROR_CODES = ['ECONNRESET', 'ETIMEDOUT']

export const KVM_RUNNER_API_VERSION = 'kvm-v1'

export interface KvmExecTaskRequest {
  task: string
  params?: Record<string, unknown>
  timeoutSeconds?: number
  actorRef?: string
  idempotencyKey?: string
}

export interface KvmExecTaskResult {
  taskId?: string
  status: string
  exitCode?: number
  stdout?: string
  stderr?: string
  refused?: string
  error?: string
  result?: unknown
  truncated?: boolean
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
  runAs?: string
  simulated?: boolean
}

function unsupported(field: string): never {
  throw new RunnerApiError(`KVM runner (kvm-v1) does not support ${field}`, 400, 'UNSUPPORTED_FIELD')
}

// Organization.sandboxMetadata and sandboxName are control-plane labels, not guest settings.
// Do not accept additional metadata (e.g. volume mounts) or silently weaken an egress policy.
function validateMetadata(metadata: Record<string, string> = {}, sandbox?: Sandbox): void {
  for (const [key, value] of Object.entries(metadata)) {
    if (key === 'organizationName') continue
    if (key === 'organizationId' && (!sandbox || value === sandbox.organizationId)) continue
    if (key === 'sandboxName' && sandbox && value === sandbox.name) continue
    if (key === 'limitNetworkEgress' && value === 'false') continue
    unsupported('metadata or network policy')
  }
}

/**
 * RunnerAdapterKvm implements RunnerAdapter for KVM Windows VM providers (apiVersion: 'kvm-v1').
 *
 * It authenticates to the KVM Provider using the existing Runner.apiKey as a Bearer token
 * and maps Daytona's sandbox lifecycle operations to the KVM Provider v1 HTTP contract:
 *   - GET    /v1/health
 *   - GET    /v1/info
 *   - GET    /v1/templates
 *   - POST   /v1/sandboxes
 *   - GET    /v1/sandboxes/:id
 *   - POST   /v1/sandboxes/:id/start
 *   - POST   /v1/sandboxes/:id/stop
 *   - DELETE /v1/sandboxes/:id
 *   - POST   /v1/sandboxes/:id/tasks
 *   - GET    /v1/sandboxes/:id/tasks/:taskId
 */
@Injectable()
export class RunnerAdapterKvm implements RunnerAdapter {
  private readonly logger = new Logger(RunnerAdapterKvm.name)
  private httpClient: AxiosInstance
  private runner: Runner

  private mapProviderState(state?: string): SandboxState {
    switch (state?.toLowerCase()) {
      case 'creating':
      case 'provisioning':
        return SandboxState.CREATING
      case 'starting':
      case 'booting':
        return SandboxState.STARTING
      case 'started':
      case 'running':
      case 'ready':
        return SandboxState.STARTED
      case 'stopping':
        return SandboxState.STOPPING
      case 'stopped':
      case 'halted':
        return SandboxState.STOPPED
      case 'destroying':
      case 'deleting':
        return SandboxState.DESTROYING
      case 'destroyed':
      case 'deleted':
        return SandboxState.DESTROYED
      case 'error':
      case 'failed':
        return SandboxState.ERROR
      default:
        return SandboxState.UNKNOWN
    }
  }

  public async init(runner: Runner): Promise<void> {
    if (!runner.apiUrl) {
      throw new Error('Runner API URL is required for kvm-v1 runner')
    }
    if (!runner.apiKey) {
      throw new Error('Runner API key is required for kvm-v1 runner')
    }

    const axiosInstance = axios.create({
      baseURL: runner.apiUrl.replace(/\/+$/, ''),
      headers: {
        Authorization: `Bearer ${runner.apiKey}`,
      },
      timeout: 15 * 60 * 1000, // 15 minutes
    })

    const retryErrorMap = new WeakMap<AxiosError, string>()

    axiosRetry(axiosInstance, {
      retries: 3,
      retryDelay: axiosRetry.exponentialDelay,
      retryCondition: (error) => {
        const matchedErrorCode = RETRYABLE_NETWORK_ERROR_CODES.find(
          (code) =>
            (error as any).code === code || error.message?.includes(code) || (error as any).cause?.code === code,
        )

        if (matchedErrorCode) {
          retryErrorMap.set(error, matchedErrorCode)
          return true
        }

        return false
      },
      onRetry: (retryCount, error, requestConfig) => {
        this.logger.warn(
          `Retrying KVM provider request due to ${retryErrorMap.get(error)} (attempt ${retryCount}): ${requestConfig.method?.toUpperCase()} ${requestConfig.url}`,
        )
      },
    })

    axiosInstance.interceptors.response.use(
      (response) => response,
      (error) => {
        const data = error.response?.data
        const errorMessage =
          (typeof data === 'object' && data !== null ? data.message || data.error : data) ||
          error.message ||
          String(error)
        const statusCode =
          (typeof data === 'object' && data !== null ? data.statusCode : undefined) ||
          error.response?.status ||
          error.status
        const code =
          (typeof data === 'object' && data !== null ? data.code : undefined) ||
          (error as any).code ||
          (error as any).cause?.code ||
          ''

        throw new RunnerApiError(String(errorMessage), statusCode, code)
      },
    )

    if (isDebugEnabled) {
      axiosDebug.addLogger(axiosInstance)
    }

    this.runner = runner
    this.httpClient = axiosInstance
  }

  async healthCheck(signal?: AbortSignal): Promise<void> {
    const response = await this.httpClient.get('/v1/health', { signal })
    const data = response.data
    const isHealthy = data?.status === 'ok' || data?.ok === true
    if (!isHealthy) {
      throw new Error('KVM runner is not healthy')
    }
    // /v1/health is unauthenticated on the KVM provider; verify Bearer credentials via /v1/info
    await this.httpClient.get('/v1/info', { signal })
  }

  async runnerInfo(signal?: AbortSignal): Promise<RunnerInfo> {
    const response = await this.httpClient.get('/v1/info', { signal })
    const data = response.data ?? {}

    let metrics = data.metrics
    if (!metrics && typeof data.maxSlots === 'number') {
      const maxSlots = Math.max(0, data.maxSlots)
      const activeSlots = Math.max(0, Number(data.activeSlots ?? 0))
      const freeSlots =
        typeof data.freeSlots === 'number' ? Math.max(0, data.freeSlots) : Math.max(0, maxSlots - activeSlots)
      const ratio = maxSlots <= 0 || freeSlots <= 0 ? 1 : Math.min(1, activeSlots / maxSlots)
      const usagePct = Math.round(ratio * 100)

      metrics = {
        currentCpuUsagePercentage: usagePct,
        currentMemoryUsagePercentage: usagePct,
        currentDiskUsagePercentage: usagePct,
        currentAllocatedCpu: Math.round((this.runner?.cpu ?? 0) * ratio),
        currentAllocatedMemoryGiB: Math.round((this.runner?.memoryGiB ?? 0) * ratio),
        currentAllocatedDiskGiB: Math.round((this.runner?.diskGiB ?? 0) * ratio),
        currentStartedSandboxes: data.startedSlots ?? activeSlots,
        currentSnapshotCount: 0,
      }
    }

    return {
      serviceHealth: data.serviceHealth,
      metrics,
      appVersion: data.appVersion ?? data.version,
    }
  }

  async sandboxInfo(sandboxId: string, signal?: AbortSignal): Promise<RunnerSandboxInfo> {
    const response = await this.httpClient.get(`/v1/sandboxes/${encodeURIComponent(sandboxId)}`, { signal })
    const data = response.data?.sandbox ?? response.data ?? {}
    // The Provider shows `error` only while the instance disk is not mounted. The sandbox itself did not fail.
    const unmounted = data.errorReason === 'INSTANCE_ROOT_DEVICE_MISMATCH'
    return {
      state: unmounted ? SandboxState.UNKNOWN : this.mapProviderState(data.state ?? data.status),
      daemonVersion: data.daemonVersion,
      backupState: BackupState.NONE,
      recoverable: false,
    }
  }

  async createSandbox(
    sandbox: Sandbox,
    snapshotRef: string,
    registry?: DockerRegistry,
    entrypoint?: string[],
    metadata?: { [key: string]: string },
    _otelEndpoint?: string,
    skipStart?: boolean,
  ): Promise<StartSandboxResponse | undefined> {
    if (sandbox.sandboxClass !== SandboxClass.WINDOWS) {
      throw new RunnerApiError('KVM runner (kvm-v1) only supports sandboxClass "windows"', 400, 'UNSUPPORTED_FIELD')
    }
    // Snapshot.ref is the exact sealed template ID, never a display name, registry ref or implicit default.
    if (!snapshotRef?.trim()) throw new RunnerApiError('KVM template ID is required', 400, 'UNSUPPORTED_TEMPLATE')
    if (skipStart) unsupported('skipStart') // Creating and then stopping would still boot the guest.
    if (registry || entrypoint?.length) unsupported('registry or entrypoint')
    if (Object.keys(sandbox.env ?? {}).length) unsupported('env')
    if (sandbox.volumes?.length) unsupported('volumes')
    if (sandbox.networkBlockAll || sandbox.networkAllowList || sandbox.linkedSandboxId) unsupported('network settings')
    if (sandbox.osUser && sandbox.osUser !== 'daytona') unsupported('custom OS user')
    if (sandbox.public) unsupported('public access')
    validateMetadata(metadata, sandbox)

    const payload = {
      id: sandbox.id,
      template: snapshotRef,
      cpu: sandbox.cpu,
      memory: sandbox.mem,
      disk: sandbox.disk,
      gpu: sandbox.gpu ?? 0,
    }

    const response = await this.httpClient.post('/v1/sandboxes', payload, {
      headers: {
        'Idempotency-Key': sandbox.id,
      },
      // The create is sent once. After a transport error the caller reads the state instead of sending it again.
      'axios-retry': { retries: 0 },
    })

    const daemonVersion = response.data?.daemonVersion ?? response.data?.sandbox?.daemonVersion
    if (!daemonVersion) {
      return undefined
    }

    return { daemonVersion }
  }

  async startSandbox(
    sandboxId: string,
    _authToken: string,
    metadata?: { [key: string]: string },
    skipStart?: boolean,
  ): Promise<StartSandboxResponse | undefined> {
    if (skipStart) unsupported('skipStart')
    validateMetadata(metadata)
    // v1 has no toolbox daemon or session. Only the runner Bearer header belongs on this request.
    const response = await this.httpClient.post(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/start`)
    const daemonVersion = response.data?.daemonVersion ?? response.data?.sandbox?.daemonVersion
    if (!daemonVersion) {
      return undefined
    }

    return { daemonVersion }
  }

  async stopSandbox(sandboxId: string, force?: boolean): Promise<void> {
    if (force) unsupported('force stop')
    await this.httpClient.post(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/stop`)
  }

  async destroySandbox(sandboxId: string): Promise<void> {
    await this.httpClient.delete(`/v1/sandboxes/${encodeURIComponent(sandboxId)}`)
  }

  async execTask(sandboxId: string, request: KvmExecTaskRequest): Promise<KvmExecTaskResult> {
    const allowed = ['task', 'params', 'timeoutSeconds', 'actorRef', 'idempotencyKey']
    if (Object.keys(request).some((key) => !allowed.includes(key))) unsupported('unknown task fields')
    const headers: Record<string, string> = {}
    if (request.idempotencyKey) {
      headers['Idempotency-Key'] = request.idempotencyKey
    }

    const payload: Record<string, unknown> = {
      task: request.task,
    }
    if (request.params !== undefined) {
      payload.params = request.params
    }
    if (request.timeoutSeconds !== undefined) {
      payload.timeoutSeconds = request.timeoutSeconds
    }
    if (request.actorRef !== undefined) {
      payload.actorRef = request.actorRef
    }

    const requestConfig: Record<string, unknown> = { headers }
    if (!request.idempotencyKey) {
      // Never auto-retry non-idempotent task executions on transient network errors
      requestConfig['axios-retry'] = { retries: 0 }
    }

    const response = await this.httpClient.post(
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/tasks`,
      payload,
      requestConfig,
    )

    return this.taskResult(response.data?.task ?? response.data)
  }

  async getTaskStatus(sandboxId: string, taskId: string): Promise<KvmExecTaskResult> {
    const response = await this.httpClient.get(
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/tasks/${encodeURIComponent(taskId)}`,
    )
    return this.taskResult(response.data?.task ?? response.data, taskId)
  }

  private taskResult(data: Partial<KvmExecTaskResult> & { id?: string } = {}, taskId?: string): KvmExecTaskResult {
    return {
      taskId: data.taskId ?? data.id ?? taskId,
      status: data.status ?? (data.refused ? 'rejected' : 'unknown'),
      truncated: data.truncated,
      stdoutTruncated: data.stdoutTruncated,
      stderrTruncated: data.stderrTruncated,
      runAs: data.runAs,
      simulated: data.simulated,
      exitCode: data.exitCode,
      stdout: data.stdout,
      stderr: data.stderr,
      refused: data.refused,
      error: data.error,
      result: data.result,
    }
  }

  async createBackup(_sandbox: Sandbox, _backupSnapshotName: string, _registry?: DockerRegistry): Promise<void> {
    throw new NotImplementedException('KVM runner (kvm-v1) does not support createBackup')
  }

  async removeSnapshot(_snapshotName: string): Promise<void> {
    throw new NotImplementedException('KVM runner (kvm-v1) does not support removeSnapshot')
  }

  async buildSnapshot(
    _buildInfo: BuildInfo,
    _organizationId?: string,
    _sourceRegistries?: DockerRegistry[],
    _registry?: DockerRegistry,
    _pushToInternalRegistry?: boolean,
  ): Promise<void> {
    throw new NotImplementedException('KVM runner (kvm-v1) does not support buildSnapshot')
  }

  async pullSnapshot(
    snapshotName: string,
    registry?: DockerRegistry,
    destinationRegistry?: DockerRegistry,
    destinationRef?: string,
    newTag?: string,
    sandboxClass?: SandboxClass,
  ): Promise<void> {
    if (
      registry ||
      destinationRegistry ||
      destinationRef ||
      newTag ||
      (sandboxClass && sandboxClass !== SandboxClass.WINDOWS)
    ) {
      unsupported('registry pull or retag')
    }
    // A sealed template cannot be pulled. Only an already admitted template can satisfy the request.
    await this.getSnapshotInfo(snapshotName)
  }

  async snapshotExists(snapshotRef: string): Promise<boolean> {
    if (!snapshotRef?.trim()) return false
    const { data } = await this.httpClient.get('/v1/templates')
    return data.items.some(
      (item: { id: string; os: string; admitted: boolean }) =>
        item.id === snapshotRef && item.os === 'windows' && item.admitted === true,
    )
  }

  async getSnapshotInfo(snapshotName: string): Promise<RunnerSnapshotInfo> {
    if (!(await this.snapshotExists(snapshotName))) {
      throw new SnapshotStateError('KVM template not found or not admitted')
    }
    return {
      name: snapshotName,
      sizeGB: 0,
      entrypoint: [],
      cmd: [],
      hash: '',
    }
  }

  async inspectSnapshotInRegistry(_snapshotName: string, _registry?: DockerRegistry): Promise<SnapshotDigestResponse> {
    throw new NotImplementedException('KVM runner (kvm-v1) does not support inspectSnapshotInRegistry')
  }

  async updateNetworkSettings(
    _sandboxId: string,
    _networkBlockAll?: boolean,
    _networkAllowList?: string,
    _networkLimitEgress?: boolean,
  ): Promise<void> {
    throw new NotImplementedException('KVM runner (kvm-v1) does not support updateNetworkSettings')
  }

  async forkSandbox(_sourceSandboxId: string, _newSandboxId: string): Promise<void> {
    throw new NotImplementedException('KVM runner (kvm-v1) does not support forkSandbox')
  }

  async createSnapshotFromSandbox(
    _sandboxId: string,
    _snapshotName: string,
    _organizationId: string,
    _registry?: DockerRegistry,
    _includeMemory?: boolean,
  ): Promise<CreateSandboxSnapshotResult | undefined> {
    throw new NotImplementedException('KVM runner (kvm-v1) does not support createSnapshotFromSandbox')
  }

  async recoverSandbox(_sandbox: Sandbox, _registry?: DockerRegistry, _skipStart?: boolean): Promise<void> {
    throw new NotImplementedException('KVM runner (kvm-v1) does not support recoverSandbox')
  }

  async resizeSandbox(
    _sandboxId: string,
    _cpu?: number,
    _memory?: number,
    _disk?: number,
    _registry?: DockerRegistry,
  ): Promise<void> {
    throw new NotImplementedException('KVM runner (kvm-v1) does not support resizeSandbox')
  }
}
