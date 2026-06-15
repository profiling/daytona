/*
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: AGPL-3.0
 */

import { MigrationInterface, QueryRunner } from 'typeorm'

export class Migration1781308800000 implements MigrationInterface {
  name = 'Migration1781308800000'

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "sandbox" ADD "signingKey" character varying`)
    await queryRunner.query(
      `UPDATE "sandbox" SET "signingKey" = md5(random()::text) || md5(random()::text) WHERE "signingKey" IS NULL`,
    )
    await queryRunner.query(`ALTER TABLE "sandbox" ALTER COLUMN "signingKey" SET NOT NULL`)
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "sandbox" DROP COLUMN "signingKey"`)
  }
}
