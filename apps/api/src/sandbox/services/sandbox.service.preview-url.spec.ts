/*
 * Copyright 2025 Daytona Platforms Inc.
 * SPDX-License-Identifier: AGPL-3.0
 */

import { NotFoundException } from '@nestjs/common'
import { BadRequestError } from '../../exceptions/bad-request.exception'
import { SandboxService } from './sandbox.service'

type ServiceMocks = {
  configService: { getOrThrow: jest.Mock }
  redis: { setex: jest.Mock }
  regionService: { findOne: jest.Mock }
  sandboxRepository: { findOne: jest.Mock }
  service: SandboxService
}

const createService = ({
  templateUrl = 'https://{{PORT}}-{{sandboxId}}.proxy.example.com',
  sandbox = {
    id: 'sandbox-123',
    authToken: 'sandbox-auth-token',
    region: 'region-1',
  },
  region = null,
}: {
  templateUrl?: string
  sandbox?: any
  region?: any
} = {}): ServiceMocks => {
  const sandboxRepository = {
    findOne: jest.fn().mockResolvedValue(sandbox),
  }
  const configService = {
    getOrThrow: jest.fn((key: string) => {
      if (key === 'proxy.templateUrl') {
        return templateUrl
      }
      throw new Error(`Unexpected config key: ${key}`)
    }),
  }
  const redis = {
    setex: jest.fn().mockResolvedValue('OK'),
  }
  const regionService = {
    findOne: jest.fn().mockResolvedValue(region),
  }

  const service = new SandboxService(
    sandboxRepository as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    configService as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    redis as any,
    regionService as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  )

  return {
    configService,
    redis,
    regionService,
    sandboxRepository,
    service,
  }
}

describe('SandboxService preview URLs', () => {
  it('returns a standard nested preview URL from the configured template', async () => {
    const { service } = createService()

    await expect(service.getPortPreviewUrl('sandbox-123', 'org-1', 3000)).resolves.toEqual({
      sandboxId: 'sandbox-123',
      url: 'https://3000-sandbox-123.proxy.example.com',
      token: 'sandbox-auth-token',
    })
  })

  it('returns a standard flattened preview URL from the configured template', async () => {
    const { service } = createService({
      templateUrl: 'https://{{PORT}}-{{sandboxId}}-proxy.example.com',
    })

    await expect(service.getPortPreviewUrl('sandbox-123', 'org-1', 3000)).resolves.toEqual({
      sandboxId: 'sandbox-123',
      url: 'https://3000-sandbox-123-proxy.example.com',
      token: 'sandbox-auth-token',
    })
  })

  it('preserves dashes in sandbox IDs for flattened standard preview URLs', async () => {
    const { service } = createService({
      templateUrl: 'https://{{PORT}}-{{sandboxId}}-proxy.example.com',
      sandbox: {
        id: 'abc-def-01',
        authToken: 'sandbox-auth-token',
        region: 'region-1',
      },
    })

    await expect(service.getPortPreviewUrl('abc-def-01', 'org-1', 3000)).resolves.toMatchObject({
      sandboxId: 'abc-def-01',
      url: 'https://3000-abc-def-01-proxy.example.com',
    })
  })

  it('returns a signed flattened preview URL from the configured template', async () => {
    const { redis, service } = createService({
      templateUrl: 'https://{{PORT}}-{{sandboxId}}-proxy.example.com',
    })

    const result = await service.getSignedPortPreviewUrl('sandbox-123', 'org-1', 3000, 300)

    expect(result).toMatchObject({
      sandboxId: 'sandbox-123',
      port: 3000,
    })
    expect(result.url).toBe(`https://3000-${result.token}-proxy.example.com`)
    expect(redis.setex).toHaveBeenCalledWith(
      `sandbox:signed-preview-url-token:3000:${result.token}`,
      300,
      'sandbox-123',
    )
  })

  it('returns a signed nested preview URL from the configured template', async () => {
    const { service } = createService()

    const result = await service.getSignedPortPreviewUrl('sandbox-123', 'org-1', 3000, 300)

    expect(result.url).toBe(`https://3000-${result.token}.proxy.example.com`)
  })

  it('leaves region proxyUrl override on the legacy nested behavior', async () => {
    const { service } = createService({
      templateUrl: 'https://{{PORT}}-{{sandboxId}}-proxy.example.com',
      region: {
        proxyUrl: 'https://region-proxy.example.com',
      },
    })

    await expect(service.getPortPreviewUrl('sandbox-123', 'org-1', 3000)).resolves.toMatchObject({
      url: 'https://3000-sandbox-123.region-proxy.example.com',
    })
  })

  it('keeps invalid port behavior unchanged', async () => {
    const { configService, service } = createService()

    await expect(service.getPortPreviewUrl('sandbox-123', 'org-1', 0)).rejects.toThrow(BadRequestError)
    expect(configService.getOrThrow).not.toHaveBeenCalled()
  })

  it('keeps missing sandbox behavior unchanged', async () => {
    const { service } = createService({ sandbox: null })

    await expect(service.getPortPreviewUrl('missing-sandbox', 'org-1', 3000)).rejects.toThrow(NotFoundException)
  })
})
