/*
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: AGPL-3.0
 */

import { Injectable } from '@nestjs/common'
import { InjectRepository } from '@nestjs/typeorm'
import { IsNull, Not, Repository } from 'typeorm'
import { Job } from '../entities/job.entity'
import { Sandbox } from '../entities/sandbox.entity'
import { JobStatus } from '../enums/job-status.enum'
import { JobType } from '../enums/job-type.enum'
import { ResourceType } from '../enums/resource-type.enum'
import { RunnerApiError } from '../errors/runner-api-error'

/** After this, an undecided create, start or stop stops being reconciled automatically and becomes a checkable error. */
export const KVM_CREATE_DEADLINE_MS = 15 * 60 * 1000

/** A black-holed runner must not hold the state-change lock until the adapter's own HTTP timeout. */
export const KVM_RECONCILE_TIMEOUT_MS = 10 * 1000

export type KvmCreateOutcome = 'started' | 'failed' | 'expired'

// Statuses that say nothing about whether the Provider did, or still does, the work.
const UNDECIDED_STATUSES = [408, 425, 429, 502, 503, 504]
const UNDECIDED_CODES = ['INTERNAL_ERROR', 'OPERATION_IN_PROGRESS', 'HOST_WORKER_TIMEOUT', 'HOST_WORKER_UNAVAILABLE']

/**
 * True only if the Provider (or the adapter, before any HTTP) explicitly refused or failed the request.
 * Without a Provider code the answer may come from a proxy, so the outcome stays unknown.
 */
export function isExplicitKvmCreateFailure(error: unknown): error is RunnerApiError {
  return (
    error instanceof RunnerApiError &&
    !!error.statusCode &&
    !!error.code &&
    !error.code.startsWith('ERR_') &&
    !UNDECIDED_STATUSES.includes(error.statusCode) &&
    !UNDECIDED_CODES.includes(error.code)
  )
}

export function isKvmCreateRecord(job: Job): boolean {
  return job.getPayload()?.kvmCreate === true
}

export function isKvmCreateOverdue(record: Job): boolean {
  return Date.now() - new Date(record.startedAt ?? record.createdAt).getTime() >= KVM_CREATE_DEADLINE_MS
}

/**
 * Durable record of the single create request a KVM sandbox may send.
 *
 * It is a `job` row whose primary key is the sandbox ID, so a sandbox can never have two. The row holds the
 * original runner, the sandbox ID, the idempotency key and, in `startedAt`, when the request was sent. It is
 * never PENDING and never enters the Redis queue: no runner can poll it, and the stale-job cron skips it.
 */
@Injectable()
export class KvmCreateRecordService {
  constructor(
    @InjectRepository(Job)
    private readonly jobRepository: Repository<Job>,
  ) {}

  find(sandboxId: string): Promise<Job | null> {
    return this.jobRepository.findOneBy({ id: sandboxId })
  }

  /** @param alreadySent - true if a create may have been sent before this record existed. */
  async ensure(sandbox: Sandbox, alreadySent: boolean): Promise<Job> {
    const existing = await this.find(sandbox.id)
    if (existing) {
      return existing
    }

    const record = new Job({
      id: sandbox.id,
      type: JobType.CREATE_SANDBOX,
      status: JobStatus.IN_PROGRESS,
      runnerId: sandbox.runnerId,
      resourceType: ResourceType.SANDBOX,
      resourceId: sandbox.id,
      payload: JSON.stringify({ kvmCreate: true, idempotencyKey: sandbox.id }),
      startedAt: alreadySent ? new Date() : null,
    })

    try {
      await this.jobRepository.insert(record)
      return record
    } catch (error) {
      const concurrent = error.code === '23505' ? await this.find(sandbox.id) : null
      if (!concurrent) {
        throw error
      }
      return concurrent
    }
  }

  outcome(record: Job): KvmCreateOutcome | null {
    if (!record.completedAt) {
      return null
    }
    return record.status === JobStatus.COMPLETED ? 'started' : (record.getResultMetadata()?.outcome ?? 'failed')
  }

  /** Takes the only right to send the create request. Persisted before the request leaves. */
  async claim(sandboxId: string): Promise<boolean> {
    const result = await this.jobRepository.update(
      { id: sandboxId, startedAt: IsNull(), completedAt: IsNull() },
      { startedAt: new Date() },
    )
    return result.affected === 1
  }

  /** Gives the right back. Only valid if no connection was made, so that nothing was sent. */
  async release(sandboxId: string): Promise<void> {
    await this.jobRepository.update({ id: sandboxId, completedAt: IsNull() }, { startedAt: null })
  }

  async complete(sandboxId: string): Promise<void> {
    await this.jobRepository.update(
      { id: sandboxId },
      { status: JobStatus.COMPLETED, completedAt: new Date(), resultMetadata: null, errorMessage: null },
    )
  }

  /**
   * Records an explicit failure. A late one also replaces an expired outcome.
   * @param absent - true if the original runner also showed that nothing is left of the sandbox.
   */
  async fail(sandboxId: string, reason: string, absent: boolean): Promise<void> {
    await this.jobRepository.update(
      { id: sandboxId, status: Not(JobStatus.COMPLETED) },
      this.closed('failed', reason, absent),
    )
  }

  async expire(sandboxId: string, reason: string): Promise<boolean> {
    const result = await this.jobRepository.update(
      { id: sandboxId, completedAt: IsNull() },
      this.closed('expired', reason, false),
    )
    return result.affected === 1
  }

  /** Closes a record whose request was never sent, so that it can never be sent later. */
  async closeUnsent(sandboxId: string, reason: string): Promise<boolean> {
    const result = await this.jobRepository.update(
      { id: sandboxId, startedAt: IsNull(), completedAt: IsNull() },
      this.closed('failed', reason, true),
    )
    return result.affected === 1
  }

  /**
   * True if this record proves that the runner holds nothing for the sandbox: the runner failed the create and
   * no longer knew the sandbox right after it, or the request was never sent. A 404 on its own never proves that.
   */
  async confirmsAbsence(sandboxId: string): Promise<boolean> {
    const record = await this.find(sandboxId)
    if (!record) {
      return false
    }
    return (
      record.getResultMetadata()?.absent === true ||
      (await this.closeUnsent(sandboxId, 'Deleted before the create request was sent'))
    )
  }

  private closed(outcome: KvmCreateOutcome, reason: string, absent: boolean) {
    return {
      status: JobStatus.FAILED,
      completedAt: new Date(),
      resultMetadata: JSON.stringify({ outcome, absent }),
      errorMessage: reason,
    }
  }
}
