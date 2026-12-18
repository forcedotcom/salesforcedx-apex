/*
 * Copyright (c) 2026, salesforce.com, inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 */

import { Connection } from '@salesforce/core';
import { format } from 'util';
import {
  ApexTestResultOutcome,
  CoveredFlowElement,
  FlowElementCoverageRecord,
  FlowTestCoverageRecord,
  FlowTestRecord,
  FlowTestRef,
  FlowVersionRecord,
  PerTestFlowCoverage,
  TestResultRaw
} from './types';
import { QUERY_RECORD_LIMIT } from './constants';
import { calculatePercentage, queryAll } from './utils';

/**
 * FlowTestCoverage.FlowTest and IsStale exist from API 67.0 (Core 262), but flow
 * coverage CLI support only ships in 266 (API 69.0), so older versions are unsupported.
 */
const MIN_API_VERSION_FOR_FLOW_COVERAGE = 69.0;

const NOT_UPDATED = 'Flow coverage was not updated by this run';
const STALE = 'Flow coverage is marked stale';
const MISSING = 'No flow coverage was recorded for this test';
const UNSUPPORTED_API_VERSION = `Flow coverage requires API version ${MIN_API_VERSION_FOR_FLOW_COVERAGE.toFixed(1)} or later`;

/** Unnamespaced flows have a null or empty prefix */
const sameNamespace = (a?: string | null, b?: string | null): boolean =>
  (a || null) === (b || null);

type Looked = { coverage: PerTestFlowCoverage; flowTestId?: string };

export class FlowCoverage {
  constructor(private readonly connection: Connection) {}

  /**
   * Attach per-test flow coverage to the flow tests in a result.
   * No-op when code coverage is off or the run has no flow tests.
   * @param isAsync async results carry FlowTest and flow version ids; sync results are looked up by name
   * @param syncStartTime epoch ms taken before the sync request was sent
   */
  public async attachCoverage(
    result: TestResultRaw,
    codeCoverage: boolean,
    isAsync: boolean,
    syncStartTime?: number
  ): Promise<void> {
    const flowTests = result.tests.filter((t) => t.flowRef);
    if (!codeCoverage || flowTests.length === 0) {
      flowTests.forEach((t) => delete t.flowRef);
      return;
    }

    if (
      parseFloat(this.connection.getApiVersion()) <
      MIN_API_VERSION_FOR_FLOW_COVERAGE
    ) {
      flowTests.forEach((t) => {
        t.flowCoverage = {
          status: 'unavailable',
          unavailableReason: UNSUPPORTED_API_VERSION
        };
        delete t.flowRef;
      });
      return;
    }

    const refs = flowTests.map((t) => t.flowRef);
    const looked = isAsync
      ? await this.lookupAsync(refs)
      : await this.lookupSync(refs, syncStartTime);
    // Fail, CompileFail and Core's flow-only Error outcome all count as not passed
    const failed = flowTests.map(
      (t) =>
        t.outcome !== ApexTestResultOutcome.Pass &&
        t.outcome !== ApexTestResultOutcome.Skip
    );
    // A failed test reports 0%, so its covered elements aren't needed
    const elements = await this.queryElements(
      looked
        .filter((l, i) => l.coverage.status === 'available' && !failed[i])
        .map((l) => l.flowTestId)
    );

    flowTests.forEach((test, i) => {
      const { coverage: found, flowTestId } = looked[i];
      if (found.status === 'available') {
        test.flowCoverage = failed[i]
          ? {
              ...found,
              numElementsCovered: 0,
              numElementsNotCovered:
                found.numElementsCovered + found.numElementsNotCovered,
              percentage: '0%',
              coveredElements: []
            }
          : {
              ...found,
              coveredElements:
                elements.get(`${flowTestId}|${found.flowVersionId}`) ?? []
            };
      } else {
        test.flowCoverage = found;
      }
      delete test.flowRef;
    });

    const runCoverage = this.runCoverage(flowTests.map((t) => t.flowCoverage));
    if (runCoverage !== undefined) {
      result.summary.flowTestRunCoverage = runCoverage;
    }
  }

  /**
   * Covered / total elements and paths across the flow versions run. Per flow version,
   * covered is the union of the elements covered by its tests (a failed test covers none).
   * The total is the same for every test of a version.
   */
  private runCoverage(coverages: PerTestFlowCoverage[]): string | undefined {
    const byVersion = new Map<
      string,
      { keys: Set<string>; best: number; total: number }
    >();
    for (const c of coverages) {
      if (c.status !== 'available') {
        continue;
      }
      const version = byVersion.get(c.flowVersionId) ?? {
        keys: new Set<string>(),
        best: 0,
        total: 0
      };
      c.coveredElements?.forEach((e) =>
        version.keys.add(`${e.elementName}|${e.path ?? ''}`)
      );
      version.best = Math.max(version.best, c.numElementsCovered);
      version.total = Math.max(
        version.total,
        c.numElementsCovered + c.numElementsNotCovered
      );
      byVersion.set(c.flowVersionId, version);
    }
    if (byVersion.size === 0) {
      return undefined;
    }
    let covered = 0;
    let total = 0;
    byVersion.forEach((v) => {
      // best is only a floor if the element rows are missing
      covered += Math.max(v.keys.size, v.best);
      total += v.total;
    });
    return calculatePercentage(covered, total);
  }

  /** Covered elements by `<flowTestId>|<flowVersionId>`, in the order they were visited */
  private async queryElements(
    flowTestIds: string[]
  ): Promise<Map<string, CoveredFlowElement[]>> {
    const rows = await this.queryByIds<FlowElementCoverageRecord>(
      'SELECT FlowTestId, FlowVersionId, ElementName, ElementType, Path, Position FROM FlowElementTestCoverage WHERE FlowTestId IN (%s)',
      [...new Set(flowTestIds)]
    );
    const elements = new Map<string, CoveredFlowElement[]>();
    rows
      .sort((x, y) => x.Position - y.Position)
      .forEach((r) => {
        const key = `${r.FlowTestId}|${r.FlowVersionId}`;
        const list = elements.get(key) ?? [];
        // A loop writes one row per visit; Core counts it once
        if (
          !list.some(
            (e) => e.elementName === r.ElementName && e.path === r.Path
          )
        ) {
          list.push({
            elementName: r.ElementName,
            elementType: r.ElementType,
            path: r.Path
          });
        }
        elements.set(key, list);
      });
    return elements;
  }

  private async lookupAsync(refs: FlowTestRef[]): Promise<Looked[]> {
    const definitionIds = [...new Set(refs.map((r) => r.flowDefinitionId))];
    const versions = await this.queryByIds<FlowVersionRecord>(
      'SELECT Id, DefinitionId, VersionNumber FROM Flow WHERE DefinitionId IN (%s)',
      definitionIds
    );
    const versionIdByKey = new Map(
      versions.map((v) => [`${v.DefinitionId}-${v.VersionNumber}`, v.Id])
    );
    const rows = await this.queryCoverage([
      ...new Set(refs.map((r) => r.flowTestId))
    ]);

    return refs.map((ref) => {
      const versionId = versionIdByKey.get(
        `${ref.flowDefinitionId}-${ref.flowVersionNumber}`
      );
      const row = rows.find(
        (r) => r.FlowTestId === ref.flowTestId && r.FlowVersionId === versionId
      );
      return {
        coverage: this.evaluate(row, ref.startTime, ref.flowVersionNumber),
        flowTestId: ref.flowTestId
      };
    });
  }

  private async lookupSync(
    refs: FlowTestRef[],
    startTime?: number
  ): Promise<Looked[]> {
    const flowTests = await this.queryByIds<FlowTestRecord>(
      'SELECT Id, DeveloperName, NamespacePrefix FROM FlowTest WHERE DeveloperName IN (%s)',
      [...new Set(refs.map((r) => r.testDeveloperName))]
    );
    const rows = await this.queryCoverage(flowTests.map((t) => t.Id));
    const versions = await this.queryByIds<FlowVersionRecord>(
      'SELECT Id, VersionNumber, Definition.DeveloperName, Definition.NamespacePrefix FROM Flow WHERE Id IN (%s)',
      [...new Set(rows.map((r) => r.FlowVersionId))]
    );
    const versionById = new Map(versions.map((v) => [v.Id, v]));

    return refs.map((ref) => {
      const testIds = new Set(
        flowTests
          .filter(
            (t) =>
              t.DeveloperName === ref.testDeveloperName &&
              sameNamespace(t.NamespacePrefix, ref.flowNamespace)
          )
          .map((t) => t.Id)
      );
      // One row per (test, version): use the most recently updated row for this flow
      const row = rows
        .filter(
          (r) =>
            testIds.has(r.FlowTestId) &&
            this.isFlow(versionById.get(r.FlowVersionId), ref)
        )
        .sort((a, b) =>
          b.LastModifiedDate.localeCompare(a.LastModifiedDate)
        )[0];
      return {
        coverage: this.evaluate(
          row,
          startTime,
          row ? versionById.get(row.FlowVersionId)?.VersionNumber : undefined
        ),
        flowTestId: row?.FlowTestId
      };
    });
  }

  private isFlow(version: FlowVersionRecord | undefined, ref: FlowTestRef) {
    return (
      version?.Definition?.DeveloperName === ref.flowDeveloperName &&
      sameNamespace(version.Definition.NamespacePrefix, ref.flowNamespace)
    );
  }

  private evaluate(
    row: FlowTestCoverageRecord | undefined,
    startTime: number | undefined,
    versionNumber: number | undefined
  ): PerTestFlowCoverage {
    if (!row) {
      return { status: 'unavailable', unavailableReason: MISSING };
    }
    if (row.IsStale) {
      return { status: 'unavailable', unavailableReason: STALE };
    }
    if (
      startTime !== undefined &&
      Date.parse(row.LastModifiedDate) < startTime
    ) {
      return { status: 'unavailable', unavailableReason: NOT_UPDATED };
    }
    return {
      status: 'available',
      flowVersionId: row.FlowVersionId,
      flowVersionNumber: versionNumber,
      numElementsCovered: row.NumElementsCovered,
      numElementsNotCovered: row.NumElementsNotCovered,
      percentage: calculatePercentage(
        row.NumElementsCovered,
        row.NumElementsCovered + row.NumElementsNotCovered
      ),
      isStale: row.IsStale
    };
  }

  /** Rows recorded by Apex tests (ApexTestClassId set) are excluded */
  private queryCoverage(
    flowTestIds: string[]
  ): Promise<FlowTestCoverageRecord[]> {
    return this.queryByIds<FlowTestCoverageRecord>(
      'SELECT FlowTestId, FlowVersionId, NumElementsCovered, NumElementsNotCovered, IsStale, LastModifiedDate FROM FlowTestCoverage WHERE ApexTestClassId = null AND FlowTestId IN (%s)',
      flowTestIds
    );
  }

  /** Queries in batches of QUERY_RECORD_LIMIT ids so a large run stays under the URI limit */
  private async queryByIds<T>(template: string, ids: string[]): Promise<T[]> {
    const quoted = ids.filter(Boolean).map((id) => `'${id}'`);
    const all: T[] = [];
    for (let i = 0; i < quoted.length; i += QUERY_RECORD_LIMIT) {
      const { records } = await queryAll<T>(
        this.connection,
        format(template, quoted.slice(i, i + QUERY_RECORD_LIMIT).join(',')),
        true
      );
      all.push(...records);
    }
    return all;
  }
}
