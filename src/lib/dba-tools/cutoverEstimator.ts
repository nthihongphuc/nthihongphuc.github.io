/**
 * SQL Server Wave Migration Cutover Downtime & SLA Estimator.
 *
 * Models phased Seed -> LogSync -> Cutover execution from mssql-wave-migration-kit,
 * including backup compression, realistic sub-linear multi-stream I/O scaling,
 * FULL tail-log vs SIMPLE differential cutover routing, and SLA margin evaluation.
 */

export type RecoveryModel = 'FULL' | 'SIMPLE';
export type MigrationStrategy = 'log_shipping' | 'single_window';
export type SlaStatus = 'PASS' | 'TIGHT' | 'EXCEEDS_SLA';

export interface CutoverInput {
  databaseSizeGb: number;
  compressionRatioPct: number;
  backupThroughputMbPerSec: number;
  restoreThroughputMbPerSec: number;
  parallelStreams: number;
  recoveryModel: RecoveryModel;
  strategy: MigrationStrategy;
  tailLogOrDiffPct: number;
  verificationAndAppFlipMin: number;
  maintenanceWindowMin: number;
}

export interface CutoverPhase {
  id: string;
  label: string;
  durationMin: number;
  pctOfDowntime: number;
  isOffline: boolean;
}

export interface CutoverEstimate {
  compressedFullSizeGb: number;
  cutoverPayloadGb: number;
  effectiveStreamFactor: number;
  effectiveBackupMbPerSec: number;
  effectiveRestoreMbPerSec: number;
  onlineSeedDurationMin: number;
  freezeAndBackupMin: number;
  restoreAndRecoverMin: number;
  verifyAndFlipMin: number;
  totalDowntimeMin: number;
  slaMarginMin: number;
  slaUtilizationPct: number;
  slaStatus: SlaStatus;
  effectiveCutoverMethod: string;
  warnings: string[];
  phases: CutoverPhase[];
}

export interface CutoverPreset {
  id: string;
  label: string;
  description: string;
  input: CutoverInput;
}

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.min(max, Math.max(min, val));
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

/**
 * Models diminishing returns for striped SQL Server backup/restore streams
 * (disk controller / network saturation beyond 4-8 files).
 */
export function computeEffectiveStreamFactor(streams: number): number {
  const s = Math.round(clamp(streams, 1, 16));
  if (s === 1) return 1.0;
  let factor = 1.0;
  for (let i = 2; i <= s; i += 1) {
    if (i <= 4) factor += 0.72;
    else if (i <= 8) factor += 0.45;
    else factor += 0.22;
  }
  return round2(factor);
}

export function estimateWaveCutover(raw: CutoverInput): CutoverEstimate {
  const databaseSizeGb = clamp(raw.databaseSizeGb, 1, 50000);
  const compressionRatioPct = clamp(raw.compressionRatioPct, 0, 90);
  const backupThroughputMbPerSec = clamp(raw.backupThroughputMbPerSec, 10, 10000);
  const restoreThroughputMbPerSec = clamp(raw.restoreThroughputMbPerSec, 10, 10000);
  const parallelStreams = Math.round(clamp(raw.parallelStreams, 1, 16));
  const tailLogOrDiffPct = clamp(raw.tailLogOrDiffPct, 0.05, 50);
  const verificationAndAppFlipMin = clamp(raw.verificationAndAppFlipMin, 1, 240);
  const maintenanceWindowMin = clamp(raw.maintenanceWindowMin, 5, 1440);

  const warnings: string[] = [];
  const effectiveStreamFactor = computeEffectiveStreamFactor(parallelStreams);
  const effectiveBackupMbPerSec = round2(backupThroughputMbPerSec * effectiveStreamFactor);
  const effectiveRestoreMbPerSec = round2(restoreThroughputMbPerSec * effectiveStreamFactor);

  const compressedFullSizeGb = round2(databaseSizeGb * (1 - compressionRatioPct / 100));
  const fullCompressedMb = compressedFullSizeGb * 1024;

  // Online pre-seeding duration (0 min downtime when log_shipping is used)
  const fullBackupMin = fullCompressedMb / effectiveBackupMbPerSec / 60;
  const fullRestoreMin = fullCompressedMb / effectiveRestoreMbPerSec / 60;

  let onlineSeedDurationMin = 0;
  let cutoverPayloadGb = compressedFullSizeGb;
  let freezeAndBackupMin = 0;
  let restoreAndRecoverMin = 0;
  let effectiveCutoverMethod = '';

  if (raw.strategy === 'single_window') {
    onlineSeedDurationMin = 0;
    cutoverPayloadGb = compressedFullSizeGb;
    // 1.5 min connection drain + full backup
    freezeAndBackupMin = round2(1.5 + fullBackupMin);
    // full restore + recovery undo/redo overhead
    restoreAndRecoverMin = round2(fullRestoreMin + 1.5);
    effectiveCutoverMethod = 'Single-Window Full Backup + Restore (Copy-DbaDatabase)';

    if (databaseSizeGb >= 100) {
      warnings.push(
        `Database is ${databaseSizeGb} GB in single_window mode. Switch to log_shipping pre-seeding to move the ${round2(fullBackupMin + fullRestoreMin)} min Full Seed online before the cutover window.`
      );
    }
  } else {
    // log_shipping phased strategy
    onlineSeedDurationMin = round2(fullBackupMin + fullRestoreMin);
    cutoverPayloadGb = round2(compressedFullSizeGb * (tailLogOrDiffPct / 100));
    const deltaMb = cutoverPayloadGb * 1024;

    if (raw.recoveryModel === 'SIMPLE') {
      effectiveCutoverMethod = 'SET READ_ONLY + Final Differential Backup + RESTORE WITH RECOVERY';
      warnings.push(
        'SIMPLE recovery model cannot take tail-log backups. Cutover routes through SET READ_ONLY + final Differential backup after online Full Seed.'
      );
      if (tailLogOrDiffPct < 2) {
        warnings.push(
          `Delta change ratio (${tailLogOrDiffPct}%) is unusually low for a SIMPLE differential window; verify modified extent volume before cutover night.`
        );
      }
      // SET READ_ONLY drain (1.5m) + Diff backup + VerifyOnly (~20% of backup)
      freezeAndBackupMin = round2(1.5 + (deltaMb / effectiveBackupMbPerSec / 60) * 1.2);
      // Diff restore + WITH RECOVERY
      restoreAndRecoverMin = round2(deltaMb / effectiveRestoreMbPerSec / 60 + 1.2);
    } else {
      effectiveCutoverMethod = 'SET SINGLE_USER + Tail-Log NORECOVERY + RESTORE WITH RECOVERY';
      // SET SINGLE_USER (0.75m) + Tail-log backup + RESTORE VERIFYONLY (~15%)
      freezeAndBackupMin = round2(0.75 + (deltaMb / effectiveBackupMbPerSec / 60) * 1.15);
      // Tail-log restore + WITH RECOVERY
      restoreAndRecoverMin = round2(deltaMb / effectiveRestoreMbPerSec / 60 + 1.0);
    }
  }

  const verifyAndFlipMin = round2(verificationAndAppFlipMin);
  const totalDowntimeMin = round2(freezeAndBackupMin + restoreAndRecoverMin + verifyAndFlipMin);
  const slaMarginMin = round2(maintenanceWindowMin - totalDowntimeMin);
  const slaUtilizationPct = round2((totalDowntimeMin / maintenanceWindowMin) * 100);

  let slaStatus: SlaStatus = 'PASS';
  if (totalDowntimeMin > maintenanceWindowMin) {
    slaStatus = 'EXCEEDS_SLA';
    warnings.push(
      `Estimated cutover downtime (${totalDowntimeMin} min) exceeds maintenance window (${maintenanceWindowMin} min) by ${round2(totalDowntimeMin - maintenanceWindowMin)} min.`
    );
  } else if (slaMarginMin < maintenanceWindowMin * 0.15) {
    slaStatus = 'TIGHT';
    warnings.push(
      `Safety buffer is under 15% (${slaMarginMin} min remaining). Add pre-cutover LogSync passes or increase striped backup streams.`
    );
  }

  if (parallelStreams > 8) {
    warnings.push(
      `Using ${parallelStreams} parallel streams yields diminishing I/O returns (effective factor ${effectiveStreamFactor}x); benchmark NAS/SMB saturation during rehearsal.`
    );
  }

  const phases: CutoverPhase[] = [
    {
      id: 'freeze-backup',
      label:
        raw.strategy === 'single_window'
          ? 'Freeze + Full Backup'
          : raw.recoveryModel === 'SIMPLE'
            ? 'Read-Only + Final Diff Backup'
            : 'Drain + Tail-Log Backup & Verify',
      durationMin: freezeAndBackupMin,
      pctOfDowntime: round2((freezeAndBackupMin / totalDowntimeMin) * 100),
      isOffline: true,
    },
    {
      id: 'restore-recover',
      label: 'Restore + WITH RECOVERY',
      durationMin: restoreAndRecoverMin,
      pctOfDowntime: round2((restoreAndRecoverMin / totalDowntimeMin) * 100),
      isOffline: true,
    },
    {
      id: 'verify-flip',
      label: 'Orphan Repair + Smoke Test + App Flip',
      durationMin: verifyAndFlipMin,
      pctOfDowntime: round2((verifyAndFlipMin / totalDowntimeMin) * 100),
      isOffline: true,
    },
  ];

  return {
    compressedFullSizeGb,
    cutoverPayloadGb,
    effectiveStreamFactor,
    effectiveBackupMbPerSec,
    effectiveRestoreMbPerSec,
    onlineSeedDurationMin,
    freezeAndBackupMin,
    restoreAndRecoverMin,
    verifyAndFlipMin,
    totalDowntimeMin,
    slaMarginMin,
    slaUtilizationPct,
    slaStatus,
    effectiveCutoverMethod,
    warnings,
    phases,
  };
}

export const CUTOVER_PRESETS: CutoverPreset[] = [
  {
    id: 'wave-1-pilot',
    label: 'Wave 1: Pilot CRM (38.6 GB, FULL)',
    description: 'Standalone pilot database matching mssql-wave-migration-kit Wave 1 fixture.',
    input: {
      databaseSizeGb: 38.6,
      compressionRatioPct: 68,
      backupThroughputMbPerSec: 180,
      restoreThroughputMbPerSec: 150,
      parallelStreams: 2,
      recoveryModel: 'FULL',
      strategy: 'log_shipping',
      tailLogOrDiffPct: 0.8,
      verificationAndAppFlipMin: 8,
      maintenanceWindowMin: 30,
    },
  },
  {
    id: 'wave-2-core',
    label: 'Wave 2: Retail Core (185.4 GB, FULL)',
    description: 'High-churn OLTP database pre-seeded online with 4 striped streams and tail-log cutover.',
    input: {
      databaseSizeGb: 185.4,
      compressionRatioPct: 65,
      backupThroughputMbPerSec: 220,
      restoreThroughputMbPerSec: 180,
      parallelStreams: 4,
      recoveryModel: 'FULL',
      strategy: 'log_shipping',
      tailLogOrDiffPct: 1.2,
      verificationAndAppFlipMin: 12,
      maintenanceWindowMin: 45,
    },
  },
  {
    id: 'wave-2-reporting-simple',
    label: 'Wave 2: Reporting (240 GB, SIMPLE)',
    description: 'SIMPLE recovery database routed through SET READ_ONLY + final 10% Differential cutover.',
    input: {
      databaseSizeGb: 240,
      compressionRatioPct: 70,
      backupThroughputMbPerSec: 200,
      restoreThroughputMbPerSec: 170,
      parallelStreams: 4,
      recoveryModel: 'SIMPLE',
      strategy: 'log_shipping',
      tailLogOrDiffPct: 10,
      verificationAndAppFlipMin: 10,
      maintenanceWindowMin: 30,
    },
  },
  {
    id: 'single-window-breach',
    label: 'Anti-Pattern: 550 GB Single Window',
    description: 'Demonstrates SLA breach when skipping online pre-seeding for a large OLTP database.',
    input: {
      databaseSizeGb: 550,
      compressionRatioPct: 55,
      backupThroughputMbPerSec: 160,
      restoreThroughputMbPerSec: 130,
      parallelStreams: 1,
      recoveryModel: 'FULL',
      strategy: 'single_window',
      tailLogOrDiffPct: 100,
      verificationAndAppFlipMin: 15,
      maintenanceWindowMin: 45,
    },
  },
];
