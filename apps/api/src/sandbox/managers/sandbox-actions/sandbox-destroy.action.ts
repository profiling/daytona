/*
 * Copyright 2025 Daytona Platforms Inc.
 * SPDX-License-Identifier: AGPL-3.0
 */

import { Injectable } from '@nestjs/common'
import { Sandbox } from '../../entities/sandbox.entity'
import { SandboxState } from '../../enums/sandbox-state.enum'
import { DONT_SYNC_AGAIN, SandboxAction, SyncState, SYNC_AGAIN } from './sandbox.action'
import { RunnerState } from '../../enums/runner-state.enum'
import { RunnerService } from '../../services/runner.service'
import { RunnerAdapterFactory } from '../../runner-adapter/runnerAdapter'
import { SandboxRepository } from '../../repositories/sandbox.repository'
import { LockCode, RedisLockProvider } from '../../common/redis-lock.provider'
import { WithSpan } from '../../../common/decorators/otel.decorator'
import { Runner } from '../../entities/runner.entity'
import { SandboxConflictError } from '../../errors/sandbox-conflict.error'
import { KVM_RUNNER_API_VERSION } from '../../runner-adapter/runnerAdapter.kvm'
import { KVM_RECONCILE_TIMEOUT_MS, KvmCreateRecordService } from '../../services/kvm-create-record.service'

@Injectable()
export class SandboxDestroyAction extends SandboxAction {
  constructor(
    protected runnerService: RunnerService,
    protected runnerAdapterFactory: RunnerAdapterFactory,
    protected sandboxRepository: SandboxRepository,
    protected redisLockProvider: RedisLockProvider,
    private readonly kvmCreateRecordService: KvmCreateRecordService,
  ) {
    super(runnerService, runnerAdapterFactory, sandboxRepository, redisLockProvider)
  }

  @WithSpan()
  async run(sandbox: Sandbox, lockCode: LockCode): Promise<SyncState> {
    if (sandbox.state === SandboxState.DESTROYED) {
      return DONT_SYNC_AGAIN
    }

    if (sandbox.state === SandboxState.ARCHIVED || sandbox.state === SandboxState.PENDING_BUILD) {
      await this.updateSandboxState(sandbox, SandboxState.DESTROYED, lockCode)
      return DONT_SYNC_AGAIN
    }

    const runner = await this.runnerService.findOneOrFail(sandbox.runnerId)
    if (runner.state !== RunnerState.READY) {
      return DONT_SYNC_AGAIN
    }

    if (runner.apiVersion === KVM_RUNNER_API_VERSION) {
      return this.destroyOnKvm(sandbox, runner, lockCode)
    }

    const runnerAdapter = await this.runnerAdapterFactory.create(runner)

    try {
      const sandboxInfo = await runnerAdapter.sandboxInfo(sandbox.id)

      if (sandboxInfo.state === SandboxState.DESTROYED) {
        await this.updateSandboxState(sandbox, SandboxState.DESTROYED, lockCode)
        return DONT_SYNC_AGAIN
      }

      if (sandbox.state !== SandboxState.DESTROYING) {
        await runnerAdapter.destroySandbox(sandbox.id)
        await this.updateSandboxState(sandbox, SandboxState.DESTROYING, lockCode)
      }

      return SYNC_AGAIN
    } catch (error) {
      if (error.response?.status === 404 || error.statusCode === 404) {
        await this.updateSandboxState(sandbox, SandboxState.DESTROYED, lockCode)
        return DONT_SYNC_AGAIN
      }

      throw error
    }
  }

  /**
   * The deletion stays pending on the original runner until that runner confirms it. An error is never a
   * terminal state here: ERROR would hide the row while the VM may still run.
   */
  private async destroyOnKvm(sandbox: Sandbox, runner: Runner, lockCode: LockCode): Promise<SyncState> {
    try {
      const runnerAdapter = await this.runnerAdapterFactory.create(runner)
      const readState = async () =>
        (await runnerAdapter.sandboxInfo(sandbox.id, AbortSignal.timeout(KVM_RECONCILE_TIMEOUT_MS))).state

      let state = await readState()
      if (state !== SandboxState.DESTROYED) {
        // Also when the runner reports `destroying`: it keeps that state after a failed attempt and waits for a
        // new DELETE. A deletion that is still running answers 409.
        await runnerAdapter.destroySandbox(sandbox.id)
        if (sandbox.state !== SandboxState.DESTROYING) {
          await this.updateSandboxState(sandbox, SandboxState.DESTROYING, lockCode)
        }
        state = await readState()
      }

      if (state === SandboxState.DESTROYED) {
        await this.updateSandboxState(sandbox, SandboxState.DESTROYED, lockCode)
      }
    } catch (error) {
      if (error instanceof SandboxConflictError) {
        throw error
      }
      // Routing and runner ownership failures also return 404. Without a tombstone, trust it only if the
      // create record proves that nothing is left on this runner.
      if (
        error.statusCode === 404 &&
        error.code === 'SANDBOX_NOT_FOUND' &&
        (await this.kvmCreateRecordService.confirmsAbsence(sandbox.id))
      ) {
        await this.updateSandboxState(sandbox, SandboxState.DESTROYED, lockCode)
        return DONT_SYNC_AGAIN
      }
      this.logger.warn(`Unconfirmed KVM deletion for sandbox ${sandbox.id} on runner ${runner.id}: ${error}`)
    }

    return DONT_SYNC_AGAIN
  }
}
