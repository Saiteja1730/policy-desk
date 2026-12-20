import type { Pool, PoolClient } from 'pg';
import { toIsoDate } from './calendar.js';
import { buildRuleBook, type RuleBook, type RuleRow } from './rulebook.js';

// Reads the rule book in force on a date. The query filters by effective date, so the
// engine never has to know about versions; it receives exactly one row per key.

export async function loadRuleBook(pool: Pool | PoolClient, asOf: Date): Promise<RuleBook> {
  const day = toIsoDate(asOf);
  const result = await pool.query<RuleRow>(
    `SELECT key, version, value, effective_from::text AS effective_from, effective_to::text AS effective_to
       FROM helpdesk.business_rule
      WHERE effective_from <= $1::date AND (effective_to IS NULL OR effective_to > $1::date)
      ORDER BY key, effective_from DESC`,
    [day],
  );
  return buildRuleBook(result.rows, day);
}

/** Company holidays for a region, as a set of YYYY-MM-DD strings for the calendar helpers. */
export async function loadHolidays(pool: Pool | PoolClient, region = 'IN'): Promise<Set<string>> {
  const result = await pool.query<{ holiday_date: string }>(
    `SELECT holiday_date::text AS holiday_date FROM helpdesk.company_holiday WHERE region = $1`,
    [region],
  );
  return new Set(result.rows.map(row => row.holiday_date));
}
