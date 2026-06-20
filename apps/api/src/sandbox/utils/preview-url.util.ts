/*
 * Copyright 2025 Daytona Platforms Inc.
 * SPDX-License-Identifier: AGPL-3.0
 */

export function buildPreviewUrl(templateUrl: string, port: number, sandboxIdOrToken: string): string {
  return templateUrl.replace('{{PORT}}', String(port)).replace('{{sandboxId}}', sandboxIdOrToken)
}
