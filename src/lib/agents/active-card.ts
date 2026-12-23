import type Database from 'better-sqlite3';
import { getDb } from '@/lib/db';

/**
 * SQL test: this `agents` row is a live card, so work may be put on it.
 *
 * `reconcileAgentRoster` keeps a retired agent's row for history and marks it
 * `is_active = 0` (migration 189). NULL counts as active, as it does there. A
 * database without the column has no retired rows, so every row passes.
 */
export function activeCardSql(alias: string, db: Database.Database = getDb()): string {
  const hasIsActive = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[])
    .some((c) => c.name === 'is_active');
  return hasIsActive ? `COALESCE(${alias}.is_active, 1) != 0` : '1 = 1';
}
