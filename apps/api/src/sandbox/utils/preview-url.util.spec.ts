/*
 * Copyright 2025 Daytona Platforms Inc.
 * SPDX-License-Identifier: AGPL-3.0
 */

import { buildPreviewUrl } from './preview-url.util'

describe('buildPreviewUrl', () => {
  it('builds a nested preview URL from the template', () => {
    expect(buildPreviewUrl('https://{{PORT}}-{{sandboxId}}.proxy.example.com', 3000, 'sandbox-123')).toBe(
      'https://3000-sandbox-123.proxy.example.com',
    )
  })

  it('builds a flattened preview URL from the template', () => {
    expect(buildPreviewUrl('https://{{PORT}}-{{sandboxId}}-proxy.example.com', 3000, 'sandbox-123')).toBe(
      'https://3000-sandbox-123-proxy.example.com',
    )
  })

  it('preserves dashes in the sandbox ID segment', () => {
    expect(buildPreviewUrl('https://{{PORT}}-{{sandboxId}}-proxy.example.com', 3000, 'abc-def-01')).toBe(
      'https://3000-abc-def-01-proxy.example.com',
    )
  })

  it('uses the sandboxId placeholder for signed preview tokens', () => {
    expect(buildPreviewUrl('https://{{PORT}}-{{sandboxId}}-proxy.example.com', 3000, 'tokenvalue')).toBe(
      'https://3000-tokenvalue-proxy.example.com',
    )
  })
})
