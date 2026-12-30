/*
 * Copyright 2025 Daytona Platforms Inc.
 * SPDX-License-Identifier: AGPL-3.0
 */

import { Injectable, Logger } from '@nestjs/common'
import { RunnerService } from '../../services/runner.service'
import { RunnerAdapter, RunnerAdapterFactory } from '../../runner-adapter/runnerAdapter'
import { Runner } from '../../entities/runner.entity'
import { Sandbox } from '../../entities/sandbox.entity'
import { SandboxRepository } from '../../repositories/sandbox.repository'
import { SandboxState } from '../../enums/sandbox-state.enum'
import { BackupState } from '../../enums/backup-state.enum'
import { RunnerState } from '../../enums/runner-state.enum'
import { SandboxConflictError } from '../../errors/sandbox-conflict.error'
import { getStateChangeLockKey } from '../../utils/lock-key.util'
import { LockCode, RedisLockProvider } from '../../common/redis-lock.provider'
import {
  isExplicitKvmCreateFailure,
  KVM_CREATE_DEADLINE_MS,
  KVM_RECONCILE_TIMEOUT_MS,
} from '../../services/kvm-create-record.service'

export const SYNC_AGAIN = 'sync-again'
export const DONT_SYNC_AGAIN = 'dont-sync-again'
export type SyncState = typeof SYNC_AGAIN | typeof DONT_SYNC_AGAIN

// A failed KVM start or stop stays recoverable, except when the instance is gone or is not provably this sandbox's.
const FINAL_KVM_OPERATION_CODES = [
  'SANDBOX_DESTROYED',
  'INSTANCE_DESTROYED',
  'OWNER_MISMATCH',
  'INSTANCE_NOT_OWNED',
  'PROCESS_IDENTITY_UNCERTAIN',
]

@Injectable()
export abstract class SandboxAction {
  protected readonly logger = new Logger(SandboxAction.name)

  constructor(
    protected readonly runnerService: RunnerService,
    protected runnerAdapterFactory: RunnerAdapterFactory,
    protected readonly sandboxRepository: SandboxRepository,
    protected readonly redisLockProvider: RedisLockProvider,
  ) {}

  abstract run(sandbox: Sandbox, lockCode: LockCode): Promise<SyncState>

  /**
   * Starts or stops a sandbox on its original KVM runner.
   *
   * STARTING or STOPPING is written before the request leaves. After that, only the runner's own state or an
   * explicit Provider refusal settles the operation; a communication error, a 503 or a 504 does not. While the
   * runner still shows the old state the request is sent again: the Provider executes start and stop
   * idempotently, and answers 409 OPERATION_IN_PROGRESS while an earlier one still runs.
   */
  protected async syncKvmOperation(
    sandbox: Sandbox,
    runner: Runner,
    target: SandboxState.STARTED | SandboxState.STOPPED,
    lockCode: LockCode,
    send: (runnerAdapter: RunnerAdapter) => Promise<unknown>,
  ): Promise<SyncState> {
    const [name, inProgress] =
      target === SandboxState.STARTED ? ['start', SandboxState.STARTING] : ['stop', SandboxState.STOPPING]
    // The start of the operation. Unlike lastActivityAt, client activity cannot move it. Losing it only
    // restarts the clock.
    const clockKey = `sandbox:${sandbox.id}:kvm-operation-started-at`
    const startClock = () => this.redisLockProvider.lock(clockKey, 24 * 60 * 60, new LockCode(String(Date.now())))

    if (sandbox.state !== inProgress) {
      if (runner.state !== RunnerState.READY) {
        return DONT_SYNC_AGAIN
      }
      await this.redisLockProvider.unlock(clockKey) // left by an earlier operation
      await startClock()
      await this.updateSandboxState(sandbox, inProgress, lockCode)
      // The update is skipped if this sync no longer owns the lock.
      return sandbox.state === inProgress ? SYNC_AGAIN : DONT_SYNC_AGAIN
    }

    await startClock() // no effect if it already runs
    const startedAt = Number((await this.redisLockProvider.getCode(clockKey))?.getCode() ?? Date.now())
    const overdue = Date.now() - startedAt >= KVM_CREATE_DEADLINE_MS

    let sending = false
    try {
      const runnerAdapter = await this.runnerAdapterFactory.create(runner)
      const read = () => runnerAdapter.sandboxInfo(sandbox.id, AbortSignal.timeout(KVM_RECONCILE_TIMEOUT_MS))

      let info = await read()
      if (info.state !== target && !overdue && runner.state === RunnerState.READY) {
        sending = true
        await send(runnerAdapter)
        sending = false
        info = await read()
      }

      if (info.state === target) {
        const resetBackup =
          target === SandboxState.STOPPED || [BackupState.ERROR, BackupState.COMPLETED].includes(sandbox.backupState)
        await this.updateSandboxState(
          sandbox,
          target,
          lockCode,
          undefined,
          undefined,
          info.daemonVersion,
          resetBackup ? BackupState.NONE : undefined,
        )
        return DONT_SYNC_AGAIN
      }
    } catch (error) {
      if (error instanceof SandboxConflictError) {
        throw error
      }
      if (sending && isExplicitKvmCreateFailure(error)) {
        const reason = `KVM ${name} failed: ${error.message} (${error.code})`
        const recoverable = !FINAL_KVM_OPERATION_CODES.includes(error.code)
        await this.updateSandboxState(
          sandbox,
          SandboxState.ERROR,
          lockCode,
          undefined,
          reason,
          undefined,
          undefined,
          recoverable,
        )
        return DONT_SYNC_AGAIN
      }
      this.logger.warn(`KVM ${name} of sandbox ${sandbox.id} on runner ${runner.id} is still undecided: ${error}`)
    }

    if (overdue) {
      const minutes = KVM_CREATE_DEADLINE_MS / 60_000
      await this.updateSandboxState(
        sandbox,
        SandboxState.ERROR,
        lockCode,
        undefined,
        `KVM ${name} outcome is still unknown after ${minutes} minutes. The sandbox and its data stay on the original runner. Recover restores the state that this runner reports.`,
        undefined,
        undefined,
        true,
      )
    }
    return DONT_SYNC_AGAIN
  }

  protected async updateSandboxState(
    sandbox: Sandbox,
    state: SandboxState,
    expectedLockCode: LockCode,
    runnerId?: string | null | undefined,
    errorReason?: string,
    daemonVersion?: string,
    backupState?: BackupState,
    recoverable?: boolean,
  ) {
    //  check if the lock code is still valid
    const lockKey = getStateChangeLockKey(sandbox.id)
    const currentLockCode = await this.redisLockProvider.getCode(lockKey)

    if (currentLockCode === null) {
      this.logger.warn(
        `no lock code found - state update action expired - skipping - sandboxId: ${sandbox.id} - state: ${state}`,
      )
      return
    }

    if (expectedLockCode.getCode() !== currentLockCode.getCode()) {
      this.logger.warn(
        `lock code mismatch - state update action expired - skipping - sandboxId: ${sandbox.id} - state: ${state}`,
      )
      return
    }

    if (state !== SandboxState.ARCHIVED && !sandbox.pending) {
      const err = new Error(`sandbox ${sandbox.id} is not in a pending state`)
      this.logger.error(err)
      return
    }

    const updateData: Partial<Sandbox> = {
      state,
    }

    if (runnerId !== undefined) {
      updateData.runnerId = runnerId
    }

    if (errorReason !== undefined) {
      updateData.errorReason = errorReason
      if (state === SandboxState.ERROR) {
        updateData.recoverable = recoverable ?? false
      }
    }

    if (sandbox.state === SandboxState.ERROR && !sandbox.errorReason) {
      updateData.errorReason = 'Sandbox is in error state during update'
      updateData.recoverable = false
    }

    if (daemonVersion !== undefined) {
      updateData.daemonVersion = daemonVersion
    }

    if (state == SandboxState.DESTROYED) {
      updateData.backupState = BackupState.NONE
    }

    if (backupState !== undefined) {
      Object.assign(updateData, Sandbox.getBackupStateUpdate(sandbox, backupState))
    }

    if (recoverable !== undefined) {
      updateData.recoverable = recoverable
    }

    await this.sandboxRepository.update(sandbox.id, { updateData, entity: sandbox })
  }
}
