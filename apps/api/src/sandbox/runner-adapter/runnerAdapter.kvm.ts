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
}

/**
 * RunnerAdapterKvm implements RunnerAdapter for KVM Windows VM providers (apiVersion: 'kvm-v1').
 *
 * It authenticates to the KVM Provider using the existing Runner.apiKey as a Bearer token
 * and maps Daytona's sandbox lifecycle operations to the KVM Provider v1 HTTP contract:
 *   - GET    /v1/health
 *   - GET    /v1/info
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

    this.httpClient = axiosInstance
  }

  async healthCheck(signal?: AbortSignal): Promise<void> {
    const response = await this.httpClient.get('/v1/health', { signal })
    const data = response.data
    const isHealthy = data?.status === 'ok' || data?.ok === true
    if (!isHealthy) {
      throw new Error('KVM runner is not healthy')
    }
  }

  async runnerInfo(signal?: AbortSignal): Promise<RunnerInfo> {
    const response = await this.httpClient.get('/v1/info', { signal })
    const data = response.data ?? {}
    return {
      serviceHealth: data.serviceHealth,
      metrics: data.metrics,
      appVersion: data.appVersion ?? data.version,
    }
  }

  async sandboxInfo(sandboxId: string): Promise<RunnerSandboxInfo> {
    const response = await this.httpClient.get(`/v1/sandboxes/${encodeURIComponent(sandboxId)}`)
    const data = response.data?.sandbox ?? response.data ?? {}
    return {
      state: this.mapProviderState(data.state ?? data.status),
      daemonVersion: data.daemonVersion,
      backupState: BackupState.NONE,
      recoverable: false,
    }
  }

  async createSandbox(
    sandbox: Sandbox,
    snapshotRef: string,
    _registry?: DockerRegistry,
    _entrypoint?: string[],
    metadata?: { [key: string]: string },
    _otelEndpoint?: string,
    skipStart?: boolean,
  ): Promise<StartSandboxResponse | undefined> {
    const payload = {
      id: sandbox.id,
      name: sandbox.name,
      template: snapshotRef || undefined,
      cpu: sandbox.cpu,
      memoryGiB: sandbox.mem,
      diskGiB: sandbox.disk,
      env: sandbox.env,
      metadata,
      organizationId: sandbox.organizationId,
      sandboxClass: sandbox.sandboxClass ?? SandboxClass.WINDOWS,
      skipStart: Boolean(skipStart),
    }

    const response = await this.httpClient.post('/v1/sandboxes', payload, {
      headers: {
        'Idempotency-Key': sandbox.id,
      },
    })
    const daemonVersion = response.data?.daemonVersion ?? response.data?.sandbox?.daemonVersion
    if (!daemonVersion) {
      return undefined
    }

    return { daemonVersion }
  }

  async startSandbox(
    sandboxId: string,
    authToken: string,
    metadata?: { [key: string]: string },
    skipStart?: boolean,
  ): Promise<StartSandboxResponse | undefined> {
    const response = await this.httpClient.post(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/start`, {
      authToken,
      metadata,
      skipStart: Boolean(skipStart),
    })
    const daemonVersion = response.data?.daemonVersion ?? response.data?.sandbox?.daemonVersion
    if (!daemonVersion) {
      return undefined
    }

    return { daemonVersion }
  }

  async stopSandbox(sandboxId: string, force?: boolean): Promise<void> {
    await this.httpClient.post(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/stop`, {
      force: Boolean(force),
    })
  }

  async destroySandbox(sandboxId: string): Promise<void> {
    await this.httpClient.delete(`/v1/sandboxes/${encodeURIComponent(sandboxId)}`)
  }

  async execTask(sandboxId: string, request: KvmExecTaskRequest): Promise<KvmExecTaskResult> {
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

    const response = await this.httpClient.post(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/tasks`, payload, {
      headers,
    })

    const data = response.data?.task ?? response.data ?? {}
    return {
      taskId: data.taskId ?? data.id,
      status: data.status ?? (data.refused ? 'refused' : 'completed'),
      exitCode: data.exitCode,
      stdout: data.stdout,
      stderr: data.stderr,
      refused: data.refused,
      error: data.error,
      result: data.result,
    }
  }

  async getTaskStatus(sandboxId: string, taskId: string): Promise<KvmExecTaskResult> {
    const response = await this.httpClient.get(
      `/v1/sandboxes/${encodeURIComponent(sandboxId)}/tasks/${encodeURIComponent(taskId)}`,
    )
    const data = response.data?.task ?? response.data ?? {}
    return {
      taskId: data.taskId ?? data.id ?? taskId,
      status: data.status ?? (data.refused ? 'refused' : 'unknown'),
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
    _snapshotName: string,
    _registry?: DockerRegistry,
    _destinationRegistry?: DockerRegistry,
    _destinationRef?: string,
    _newTag?: string,
    _sandboxClass?: SandboxClass,
  ): Promise<void> {
    throw new NotImplementedException('KVM runner (kvm-v1) does not support pullSnapshot')
  }

  async snapshotExists(_snapshotRef: string): Promise<boolean> {
    throw new NotImplementedException('KVM runner (kvm-v1) does not support snapshotExists')
  }

  async getSnapshotInfo(_snapshotName: string): Promise<RunnerSnapshotInfo> {
    throw new NotImplementedException('KVM runner (kvm-v1) does not support getSnapshotInfo')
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
