import { describe, expect, it } from 'vitest';
import {
  DDL_PRESETS,
  lintPostgresDdl,
  splitSqlStatements,
} from '../src/lib/dba-tools/ddlLinter';
import {
  NAME_MATCHER_PRESETS,
  canonicalize,
  matchIdentifiers,
  naiveSnakeCase,
  parseIdentifierList,
  parseOverridesText,
} from '../src/lib/dba-tools/nameMatcher';
import {
  CUTOVER_PRESETS,
  computeEffectiveStreamFactor,
  estimateWaveCutover,
} from '../src/lib/dba-tools/cutoverEstimator';

describe('PostgreSQL Zero-Downtime DDL Linter (ZD001-ZD006)', () => {
  it('flags unsafe legacy migration preset with ZD006, ZD001, ZD002, ZD003, and ZD005', () => {
    const unsafe = DDL_PRESETS.find((p) => p.id === 'unsafe-legacy');
    expect(unsafe).toBeDefined();

    const report = lintPostgresDdl(unsafe!.sql);
    expect(report.passed).toBe(false);
    expect(report.hasActiveLockTimeout).toBe(false);
    const rules = new Set(report.findings.map((f) => f.ruleId));
    expect(rules.has('ZD006')).toBe(true);
    expect(rules.has('ZD001')).toBe(true);
    expect(rules.has('ZD002')).toBe(true);
    expect(rules.has('ZD003')).toBe(true);
    expect(rules.has('ZD005')).toBe(true);
  });

  it('passes safe zero-downtime migration preset with validated CHECK NOT NULL gate', () => {
    const safe = DDL_PRESETS.find((p) => p.id === 'safe-zero-downtime');
    expect(safe).toBeDefined();

    const report = lintPostgresDdl(safe!.sql);
    expect(report.passed).toBe(true);
    expect(report.hasActiveLockTimeout).toBe(true);
    expect(report.findings).toHaveLength(0);
    expect(report.statementsChecked).toBe(7);
  });

  it('passes approved column drop when annotated with -- lint-ignore: ZD004', () => {
    const approved = DDL_PRESETS.find((p) => p.id === 'approved-drop');
    expect(approved).toBeDefined();

    const report = lintPostgresDdl(approved!.sql);
    expect(report.passed).toBe(true);
    expect(report.findings).toHaveLength(0);
  });

  it('rejects zero lock_timeout and detects RESET lock_timeout before subsequent DDL', () => {
    const sql = `
      SET lock_timeout = '0ms';
      CREATE INDEX CONCURRENTLY idx_a ON retail.orders (customer_id);
    `;
    const report = lintPostgresDdl(sql);
    expect(report.passed).toBe(false);
    expect(report.findings.some((f) => f.ruleId === 'ZD006')).toBe(true);

    const resetSql = `
      SET lock_timeout = '3s';
      RESET lock_timeout;
      DROP TABLE retail.legacy_orders;
    `;
    const resetReport = lintPostgresDdl(resetSql);
    expect(resetReport.findings.some((f) => f.ruleId === 'ZD006')).toBe(true);
    expect(resetReport.findings.some((f) => f.ruleId === 'ZD004')).toBe(true);
  });

  it('handles dollar-quoted blocks and nested block comments accurately when splitting SQL', () => {
    const sql = `
      /* outer /* nested */ comment ; */
      SET lock_timeout = '2s';
      CREATE FUNCTION retail.noop() RETURNS void LANGUAGE plpgsql AS $fn$
      BEGIN
        PERFORM 1;
      END;
      $fn$;
    `;
    const chunks = splitSqlStatements(sql);
    expect(chunks).toHaveLength(2);
    const report = lintPostgresDdl(sql);
    expect(report.passed).toBe(true);
  });

  it('flags DROP INDEX without CONCURRENTLY and ADD FOREIGN KEY without NOT VALID', () => {
    const sql = `
      SET lock_timeout = '3s';
      DROP INDEX idx_old_orders;
      ALTER TABLE retail.order_items
        ADD CONSTRAINT fk_items_order FOREIGN KEY (order_id) REFERENCES retail.orders (order_id);
    `;
    const report = lintPostgresDdl(sql);
    expect(report.passed).toBe(false);
    expect(report.findings.map((f) => f.ruleId)).toEqual(['ZD001', 'ZD003']);
  });
});

describe('SQL Server -> PostgreSQL Canonical-Token Name Matcher', () => {
  it('normalizes acronyms cleanly where naive regex fails', () => {
    expect(canonicalize('SKUCode')).toBe('skucode');
    expect(canonicalize('sku_code')).toBe('skucode');
    expect(naiveSnakeCase('SKUCode')).toBe('s_k_u_code');
    expect(naiveSnakeCase('OrderDateUTC')).toBe('order_date_u_t_c');

    const preset = NAME_MATCHER_PRESETS.find((p) => p.id === 'acronyms-clean')!;
    const report = matchIdentifiers(
      parseIdentifierList(preset.sourceText),
      parseIdentifierList(preset.targetText),
      parseOverridesText(preset.overridesText)
    );

    expect(report.status).toBe('PASS');
    expect(report.matched).toHaveLength(6);
    expect(report.collisions).toHaveLength(0);
    expect(report.naiveFalseNegativesAvoided).toBe(5);
  });

  it('refuses to guess on canonical collisions on either source or target side', () => {
    const report = matchIdentifiers(
      ['OrderID', 'Order_ID', 'CustomerID'],
      ['order_id', 'legacy_order_id', 'customer_id']
    );
    expect(report.status).toBe('COLLISION');
    expect(report.collisions).toHaveLength(1);
    expect(report.collisions[0].canonicalToken).toBe('orderid');
    expect(report.collisions[0].sourceNames).toEqual(['OrderID', 'Order_ID']);

    // Target-side collision
    const tgtCollision = matchIdentifiers(['OrderID'], ['order_id', 'orderid']);
    expect(tgtCollision.status).toBe('COLLISION');
    expect(tgtCollision.collisions[0].targetNames).toEqual(['order_id', 'orderid']);
  });

  it('never silently falls back on invalid overrides and never auto-matches empty canonical tokens', () => {
    const report = matchIdentifiers(
      ['OrderID', '___'],
      ['order_id', '---'],
      { OrderID: 'nonexistent_col' }
    );

    expect(report.status).toBe('COLLISION');
    expect(report.invalidOverrides).toHaveLength(1);
    expect(report.matched).toHaveLength(0);
    expect(report.unmatchedSource).toEqual(['OrderID', '___']);
    expect(report.unmatchedTarget).toEqual(['---', 'order_id']);
  });

  it('resolves collisions deterministically when explicit overrides are supplied', () => {
    const preset = NAME_MATCHER_PRESETS.find((p) => p.id === 'collision-resolved')!;
    const report = matchIdentifiers(
      parseIdentifierList(preset.sourceText),
      parseIdentifierList(preset.targetText),
      parseOverridesText(preset.overridesText)
    );
    expect(report.status).toBe('PASS');
    expect(report.collisions).toHaveLength(0);
    expect(report.unmatchedSource).toHaveLength(0);
    expect(report.unmatchedTarget).toHaveLength(0);
    expect(report.matched).toHaveLength(4);
  });
});

describe('SQL Server Wave Cutover Downtime & SLA Estimator', () => {
  it('models realistic sub-linear parallel stream scaling', () => {
    expect(computeEffectiveStreamFactor(1)).toBe(1);
    const f4 = computeEffectiveStreamFactor(4);
    const f8 = computeEffectiveStreamFactor(8);
    const f16 = computeEffectiveStreamFactor(16);
    expect(f4).toBeGreaterThan(2.5);
    expect(f4).toBeLessThan(4);
    expect(f8).toBeGreaterThan(f4);
    expect(f8).toBeLessThan(8);
    expect(f16).toBeGreaterThan(f8);
    expect(f16).toBeLessThan(10);
  });

  it('passes SLA cleanly for pre-seeded FULL log-shipping Wave 2 Retail Core preset', () => {
    const preset = CUTOVER_PRESETS.find((p) => p.id === 'wave-2-core')!;
    const est = estimateWaveCutover(preset.input);

    expect(est.slaStatus).toBe('PASS');
    expect(est.onlineSeedDurationMin).toBeGreaterThan(0);
    expect(est.totalDowntimeMin).toBeLessThan(preset.input.maintenanceWindowMin);
    expect(est.slaMarginMin).toBeGreaterThan(0);
    expect(est.effectiveCutoverMethod).toContain('Tail-Log');
    expect(est.phases).toHaveLength(3);
  });

  it('routes SIMPLE recovery model in log_shipping mode through SET READ_ONLY + Differential with warning', () => {
    const preset = CUTOVER_PRESETS.find((p) => p.id === 'wave-2-reporting-simple')!;
    const est = estimateWaveCutover(preset.input);

    expect(est.effectiveCutoverMethod).toContain('SET READ_ONLY');
    expect(est.effectiveCutoverMethod).toContain('Differential');
    expect(est.warnings.some((w) => w.includes('SIMPLE recovery model'))).toBe(true);
  });

  it('flags EXCEEDS_SLA and warns on large single_window migrations', () => {
    const preset = CUTOVER_PRESETS.find((p) => p.id === 'single-window-breach')!;
    const est = estimateWaveCutover(preset.input);

    expect(est.slaStatus).toBe('EXCEEDS_SLA');
    expect(est.onlineSeedDurationMin).toBe(0);
    expect(est.slaMarginMin).toBeLessThan(0);
    expect(est.warnings.some((w) => w.includes('single_window'))).toBe(true);
    expect(est.warnings.some((w) => w.includes('exceeds maintenance window'))).toBe(true);
  });

  it('flags TIGHT SLA status when remaining buffer is under 15%', () => {
    const est = estimateWaveCutover({
      databaseSizeGb: 180,
      compressionRatioPct: 60,
      backupThroughputMbPerSec: 180,
      restoreThroughputMbPerSec: 150,
      parallelStreams: 2,
      recoveryModel: 'FULL',
      strategy: 'log_shipping',
      tailLogOrDiffPct: 1.5,
      verificationAndAppFlipMin: 25,
      maintenanceWindowMin: 30,
    });

    expect(est.slaStatus).toBe('TIGHT');
    expect(est.slaMarginMin).toBeGreaterThanOrEqual(0);
    expect(est.warnings.some((w) => w.includes('under 15%'))).toBe(true);
  });
});
