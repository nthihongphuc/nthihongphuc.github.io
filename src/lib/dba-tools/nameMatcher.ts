/**
 * SQL Server -> PostgreSQL Canonical-Token Identifier Matcher & Collision Detector.
 *
 * Pure TypeScript browser-native port of mssql-to-pg-parity-kit Layer 1 (src/comparators/naming.py).
 */

export interface MatchedPair {
  source: string;
  target: string;
  method: 'override' | 'canonical';
  canonicalToken: string;
  naiveRegexOutput: string;
  naiveWouldFail: boolean;
}

export interface CanonicalCollision {
  canonicalToken: string;
  sourceNames: string[];
  targetNames: string[];
}

export interface InvalidOverride {
  source: string;
  target: string;
  reason: string;
}

export interface NameMatchReport {
  status: 'PASS' | 'COLLISION' | 'DRIFT';
  matched: MatchedPair[];
  unmatchedSource: string[];
  unmatchedTarget: string[];
  collisions: CanonicalCollision[];
  invalidOverrides: InvalidOverride[];
  naiveFalseNegativesAvoided: number;
}

export interface NameMatcherPreset {
  id: string;
  label: string;
  description: string;
  sourceText: string;
  targetText: string;
  overridesText: string;
}

const NON_ALNUM_RE = /[^a-zA-Z0-9]+/g;

/**
 * Strips all non-alphanumeric characters and lowercases.
 * Examples: SKUCode -> skucode, sku_code -> skucode, VATAmount -> vatamount.
 */
export function canonicalize(name: string): string {
  return name.replace(NON_ALNUM_RE, '').toLowerCase();
}

/**
 * Demonstrates why naive regex PascalCase -> snake_case conversion breaks on acronyms
 * (e.g., SKUCode -> s_k_u_code, OrderDateUTC -> order_date_u_t_c).
 */
export function naiveSnakeCase(name: string): string {
  return name
    .trim()
    .replace(/([A-Z])/g, '_$1')
    .replace(/^_+/, '')
    .replace(/_+/g, '_')
    .toLowerCase();
}

export function parseIdentifierList(raw: string): string[] {
  const seen = new Set<string>();
  const items: string[] = [];
  for (const part of raw.split(/[\n,;]+/)) {
    const cleaned = part.trim();
    if (cleaned.length > 0 && !seen.has(cleaned)) {
      seen.add(cleaned);
      items.push(cleaned);
    }
  }
  return items;
}

export function parseOverridesText(raw: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const sepMatch = trimmed.match(/^(.+?)\s*(?:->|=|:)\s*(.+)$/);
    if (sepMatch) {
      const src = sepMatch[1].trim();
      const tgt = sepMatch[2].trim();
      if (src && tgt) {
        map[src] = tgt;
      }
    }
  }
  return map;
}

/**
 * Matches SQL Server source identifiers against PostgreSQL target identifiers:
 * 1. Explicit overrides applied first (invalid overrides never silently fall back).
 * 2. Canonical-token grouping on remaining unconsumed identifiers.
 * 3. Symbol-only empty canonical tokens never auto-match; collisions on either side
 *    are flagged as CRITICAL instead of guessing.
 */
export function matchIdentifiers(
  sourceNames: string[],
  targetNames: string[],
  overrides: Record<string, string> = {}
): NameMatchReport {
  const srcSet = new Set(sourceNames);
  const tgtSet = new Set(targetNames);

  const matched: MatchedPair[] = [];
  const unmatchedSource: string[] = [];
  const unmatchedTarget: string[] = [];
  const collisions: CanonicalCollision[] = [];
  const invalidOverrides: InvalidOverride[] = [];

  const consumedSrc = new Set<string>();
  const consumedTgt = new Set<string>();

  // Step 1: Explicit overrides first
  for (const [srcName, tgtName] of Object.entries(overrides)) {
    if (!srcSet.has(srcName)) {
      invalidOverrides.push({
        source: srcName,
        target: tgtName,
        reason: `Override source '${srcName}' not found in SQL Server list.`,
      });
      continue;
    }
    if (!tgtSet.has(tgtName)) {
      invalidOverrides.push({
        source: srcName,
        target: tgtName,
        reason: `Override target '${tgtName}' not found in PostgreSQL list.`,
      });
      if (!consumedSrc.has(srcName)) {
        consumedSrc.add(srcName);
        unmatchedSource.push(srcName);
      }
      continue;
    }
    if (consumedSrc.has(srcName) || consumedTgt.has(tgtName)) {
      invalidOverrides.push({
        source: srcName,
        target: tgtName,
        reason: `Duplicate override targeting already-mapped identifier '${srcName}' -> '${tgtName}'.`,
      });
      if (!consumedSrc.has(srcName)) {
        consumedSrc.add(srcName);
        unmatchedSource.push(srcName);
      }
      continue;
    }

    const naive = naiveSnakeCase(srcName);
    matched.push({
      source: srcName,
      target: tgtName,
      method: 'override',
      canonicalToken: canonicalize(srcName),
      naiveRegexOutput: naive,
      naiveWouldFail: naive !== tgtName,
    });
    consumedSrc.add(srcName);
    consumedTgt.add(tgtName);
  }

  // Step 2: Canonical grouping for unconsumed identifiers
  const srcGroups = new Map<string, string[]>();
  const tgtGroups = new Map<string, string[]>();

  for (const s of sourceNames) {
    if (consumedSrc.has(s)) continue;
    const token = canonicalize(s);
    const list = srcGroups.get(token) ?? [];
    list.push(s);
    srcGroups.set(token, list);
  }

  for (const t of targetNames) {
    if (consumedTgt.has(t)) continue;
    const token = canonicalize(t);
    const list = tgtGroups.get(token) ?? [];
    list.push(t);
    tgtGroups.set(token, list);
  }

  const allTokens = Array.from(new Set([...srcGroups.keys(), ...tgtGroups.keys()])).sort();

  // Step 3: Empty-token guard, collision guard, deterministic 1-to-1 matching
  for (const token of allTokens) {
    const sNames = (srcGroups.get(token) ?? []).slice().sort();
    const tNames = (tgtGroups.get(token) ?? []).slice().sort();

    if (token === '') {
      unmatchedSource.push(...sNames);
      unmatchedTarget.push(...tNames);
      continue;
    }

    if (sNames.length > 1 || tNames.length > 1) {
      collisions.push({
        canonicalToken: token,
        sourceNames: sNames,
        targetNames: tNames,
      });
      continue;
    }

    if (sNames.length === 1 && tNames.length === 1) {
      const naive = naiveSnakeCase(sNames[0]);
      matched.push({
        source: sNames[0],
        target: tNames[0],
        method: 'canonical',
        canonicalToken: token,
        naiveRegexOutput: naive,
        naiveWouldFail: naive !== tNames[0],
      });
    } else if (sNames.length === 1) {
      unmatchedSource.push(sNames[0]);
    } else if (tNames.length === 1) {
      unmatchedTarget.push(tNames[0]);
    }
  }

  unmatchedSource.sort();
  unmatchedTarget.sort();

  const naiveFalseNegativesAvoided = matched.filter(
    (pair) => pair.method === 'canonical' && pair.naiveWouldFail
  ).length;

  let status: NameMatchReport['status'] = 'PASS';
  if (collisions.length > 0 || invalidOverrides.length > 0) {
    status = 'COLLISION';
  } else if (unmatchedSource.length > 0 || unmatchedTarget.length > 0) {
    status = 'DRIFT';
  }

  return {
    status,
    matched,
    unmatchedSource,
    unmatchedTarget,
    collisions,
    invalidOverrides,
    naiveFalseNegativesAvoided,
  };
}

export const NAME_MATCHER_PRESETS: NameMatcherPreset[] = [
  {
    id: 'acronyms-clean',
    label: 'Enterprise Acronyms (Zero Noise)',
    description: 'Matches SKUCode, VATAmount, OrderDateUTC, HTTPStatusCode, and CustomerID cleanly where naive regex fails.',
    sourceText: `CustomerID
SKUCode
VATAmount
OrderDateUTC
HTTPStatusCode
PaymentRefCode`,
    targetText: `customer_id
sku_code
vat_amount
order_date_utc
http_status_code
external_payment_ref`,
    overridesText: `PaymentRefCode -> external_payment_ref`,
  },
  {
    id: 'collision-hazard',
    label: 'Canonical Collision Hazard',
    description: 'Shows Zero-Guess safety: OrderID + Order_ID both normalize to orderid, halting auto-match until disambiguated.',
    sourceText: `OrderID
Order_ID
CustomerID
PromoChannelCode`,
    targetText: `order_id
legacy_order_id
customer_id
promo_chnl_cd`,
    overridesText: ``,
  },
  {
    id: 'collision-resolved',
    label: 'Disambiguated via Overrides',
    description: 'Explicit overrides bind ambiguous source/target columns first so Layer 1 achieves 100% deterministic parity.',
    sourceText: `OrderID
Order_ID
CustomerID
PromoChannelCode`,
    targetText: `order_id
legacy_order_id
customer_id
promo_chnl_cd`,
    overridesText: `OrderID -> order_id
Order_ID -> legacy_order_id
PromoChannelCode -> promo_chnl_cd`,
  },
];
