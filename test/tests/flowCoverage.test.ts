/*
 * Copyright (c) 2026, salesforce.com, inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 */

import { Connection } from '@salesforce/core';
import { expect } from 'chai';
import { createSandbox, SinonStub } from 'sinon';
import { FlowCoverage } from '../../src/tests/flowCoverage';
import {
  ApexTestResultDataRaw,
  ApexTestResultOutcome,
  FlowTestRef,
  TestCategory,
  TestResultRaw
} from '../../src/tests/types';

const RUN_START = Date.parse('2026-12-01T10:00:00.000Z');
const FRESH = '2026-12-01T10:00:05.000Z';
const OLD = '2026-12-01T09:00:00.000Z';

type Row = {
  FlowTestId: string;
  FlowVersionId: string;
  NumElementsCovered: number;
  NumElementsNotCovered: number;
  IsStale?: boolean;
  LastModifiedDate?: string;
};

const row = (o: Row) => ({ IsStale: false, LastModifiedDate: FRESH, ...o });

const el = (
  FlowTestId: string,
  Position: number,
  ElementName: string,
  Path: string | null = null,
  FlowVersionId = 'v1'
) => ({
  FlowTestId,
  FlowVersionId,
  ElementName,
  ElementType: 'FlowAssignment',
  Path,
  Position
});

const flowTest = (
  name: string,
  ref: Partial<FlowTestRef>,
  outcome = ApexTestResultOutcome.Pass,
  category: string = TestCategory.Flow
): ApexTestResultDataRaw =>
  ({
    id: name,
    methodName: name,
    fullName: name,
    outcome,
    category,
    flowRef: { testDeveloperName: name, flowDeveloperName: 'F1', ...ref }
  }) as ApexTestResultDataRaw;

const asyncRef = (testId: string, version = 1): Partial<FlowTestRef> => ({
  flowTestId: testId,
  flowDefinitionId: 'def1',
  flowVersionNumber: version,
  startTime: RUN_START
});

const raw = (tests: ApexTestResultDataRaw[]): TestResultRaw =>
  ({ summary: {}, tests }) as TestResultRaw;

describe('FlowCoverage', () => {
  const sandbox = createSandbox();
  let query: SinonStub;
  let flowCoverage: FlowCoverage;

  const respond = (handlers: Record<string, unknown[]>) => {
    query.callsFake((q: string) => {
      const key = Object.keys(handlers).find((k) => q.includes(`FROM ${k} `));
      return Promise.resolve({
        done: true,
        totalSize: 0,
        records: key ? handlers[key] : []
      });
    });
  };

  beforeEach(() => {
    query = sandbox.stub();
    flowCoverage = new FlowCoverage({
      tooling: { query },
      getApiVersion: () => '69.0'
    } as unknown as Connection);
  });
  afterEach(() => sandbox.restore());

  describe('async', () => {
    const flows = [
      { Id: 'v1', DefinitionId: 'def1', VersionNumber: 1 },
      { Id: 'v2', DefinitionId: 'def1', VersionNumber: 2 }
    ];

    it('attaches each test its own coverage and ignores other versions and Apex rows', async () => {
      respond({
        Flow: flows,
        FlowTestCoverage: [
          row({
            FlowTestId: 't1',
            FlowVersionId: 'v1',
            NumElementsCovered: 2,
            NumElementsNotCovered: 2
          }),
          row({
            FlowTestId: 't1',
            FlowVersionId: 'v2',
            NumElementsCovered: 4,
            NumElementsNotCovered: 0
          }),
          row({
            FlowTestId: 't2',
            FlowVersionId: 'v1',
            NumElementsCovered: 1,
            NumElementsNotCovered: 3
          })
        ],
        FlowElementTestCoverage: [
          el('t1', 2, 'Wait_1', 'WAIT__DEFAULT'),
          el('t1', 1, 'Wait_1'),
          el('t1', 1, 'Other', null, 'v2'),
          el('t2', 1, 'Wait_1')
        ]
      });
      const apex = {
        id: 'a',
        category: TestCategory.Apex
      } as ApexTestResultDataRaw;
      const result = raw([
        flowTest('t1', asyncRef('t1')),
        flowTest('t2', asyncRef('t2')),
        apex
      ]);

      await flowCoverage.attachCoverage(result, true, true);

      expect(result.tests[0].flowCoverage).to.deep.equal({
        status: 'available',
        flowVersionId: 'v1',
        flowVersionNumber: 1,
        numElementsCovered: 2,
        numElementsNotCovered: 2,
        percentage: '50%',
        isStale: false,
        coveredElements: [
          { elementName: 'Wait_1', elementType: 'FlowAssignment', path: null },
          {
            elementName: 'Wait_1',
            elementType: 'FlowAssignment',
            path: 'WAIT__DEFAULT'
          }
        ]
      });
      expect(result.tests[1].flowCoverage.percentage).to.equal('25%');
      expect(apex.flowCoverage).to.be.undefined;
      expect(result.tests[0].flowRef).to.be.undefined;
      const coverageQuery = query
        .getCalls()
        .map((c) => c.args[0] as string)
        .find((q) => q.includes('FROM FlowTestCoverage'));
      expect(coverageQuery).to.include('ApexTestClassId = null');
    });

    it('reports unavailable when coverage predates the run, is stale or missing', async () => {
      respond({
        Flow: flows,
        FlowTestCoverage: [
          row({
            FlowTestId: 't1',
            FlowVersionId: 'v1',
            NumElementsCovered: 2,
            NumElementsNotCovered: 2,
            LastModifiedDate: OLD
          }),
          row({
            FlowTestId: 't2',
            FlowVersionId: 'v1',
            NumElementsCovered: 2,
            NumElementsNotCovered: 2,
            IsStale: true
          })
        ]
      });
      const result = raw([
        flowTest('t1', asyncRef('t1')),
        flowTest('t2', asyncRef('t2')),
        flowTest('t3', asyncRef('t3'))
      ]);

      await flowCoverage.attachCoverage(result, true, true);

      expect(result.tests.map((t) => t.flowCoverage.status)).to.deep.equal([
        'unavailable',
        'unavailable',
        'unavailable'
      ]);
      expect(result.tests[0].flowCoverage.unavailableReason).to.match(
        /not updated/
      );
      expect(result.tests[1].flowCoverage.unavailableReason).to.match(/stale/);
      expect(result.tests[2].flowCoverage.unavailableReason).to.match(
        /No flow coverage/
      );
    });

    it('reports 0% for a failed test but keeps the passing test percent', async () => {
      respond({
        Flow: flows,
        FlowTestCoverage: [
          row({
            FlowTestId: 't1',
            FlowVersionId: 'v1',
            NumElementsCovered: 2,
            NumElementsNotCovered: 2
          }),
          row({
            FlowTestId: 't2',
            FlowVersionId: 'v1',
            NumElementsCovered: 2,
            NumElementsNotCovered: 2
          })
        ]
      });
      const result = raw([
        flowTest('t1', asyncRef('t1'), ApexTestResultOutcome.Fail),
        flowTest('t2', asyncRef('t2'))
      ]);

      await flowCoverage.attachCoverage(result, true, true);

      expect(result.tests[0].flowCoverage.percentage).to.equal('0%');
      expect(result.tests[0].flowCoverage.numElementsCovered).to.equal(0);
      expect(result.tests[0].flowCoverage.numElementsNotCovered).to.equal(4);
      expect(result.tests[1].flowCoverage.percentage).to.equal('50%');
    });

    it('reports 0% for a flow test that errored', async () => {
      respond({
        Flow: flows,
        FlowTestCoverage: [
          row({
            FlowTestId: 't1',
            FlowVersionId: 'v1',
            NumElementsCovered: 2,
            NumElementsNotCovered: 2
          })
        ]
      });
      // Core reports Error for a flow test that threw instead of failing an assertion
      const result = raw([
        flowTest(
          't1',
          asyncRef('t1'),
          'Error' as unknown as ApexTestResultOutcome
        )
      ]);

      await flowCoverage.attachCoverage(result, true, true);

      expect(result.tests[0].flowCoverage.status).to.equal('available');
      expect(result.tests[0].flowCoverage.percentage).to.equal('0%');
      expect(result.tests[0].flowCoverage.coveredElements).to.deep.equal([]);
    });

    it('does not repeat an element a loop visited more than once', async () => {
      respond({
        Flow: flows,
        FlowTestCoverage: [
          row({
            FlowTestId: 't1',
            FlowVersionId: 'v1',
            NumElementsCovered: 2,
            NumElementsNotCovered: 2
          })
        ],
        FlowElementTestCoverage: [
          el('t1', 1, 'Loop_1', 'LOOP_NEXT'),
          el('t1', 2, 'Loop_1', 'LOOP_NEXT'),
          el('t1', 3, 'Loop_1', 'LOOP_END')
        ]
      });
      const result = raw([flowTest('t1', asyncRef('t1'))]);

      await flowCoverage.attachCoverage(result, true, true);

      expect(
        result.tests[0].flowCoverage.coveredElements.map((e) => e.path)
      ).to.deep.equal(['LOOP_NEXT', 'LOOP_END']);
    });

    it('sets flowTestRunCoverage to the union of covered elements per flow version', async () => {
      respond({
        Flow: flows,
        FlowTestCoverage: [
          row({
            FlowTestId: 't1',
            FlowVersionId: 'v1',
            NumElementsCovered: 2,
            NumElementsNotCovered: 2
          }),
          row({
            FlowTestId: 't2',
            FlowVersionId: 'v1',
            NumElementsCovered: 2,
            NumElementsNotCovered: 2
          })
        ],
        FlowElementTestCoverage: [
          el('t1', 1, 'A'),
          el('t1', 2, 'B'),
          el('t2', 1, 'B'),
          el('t2', 2, 'C')
        ]
      });
      const result = raw([
        flowTest('t1', asyncRef('t1')),
        flowTest('t2', asyncRef('t2'))
      ]);

      await flowCoverage.attachCoverage(result, true, true);

      expect(result.summary.flowTestRunCoverage).to.equal('75%');
      expect(result.summary.testRunCoverage).to.be.undefined;
    });

    it('adds nothing to flowTestRunCoverage for a failed test or an unavailable one', async () => {
      respond({
        Flow: flows,
        FlowTestCoverage: [
          row({
            FlowTestId: 't1',
            FlowVersionId: 'v1',
            NumElementsCovered: 2,
            NumElementsNotCovered: 2
          }),
          row({
            FlowTestId: 't2',
            FlowVersionId: 'v1',
            NumElementsCovered: 3,
            NumElementsNotCovered: 1
          })
        ],
        FlowElementTestCoverage: [
          el('t1', 1, 'A'),
          el('t1', 2, 'B'),
          el('t2', 1, 'C')
        ]
      });
      const result = raw([
        flowTest('t1', asyncRef('t1')),
        flowTest('t2', asyncRef('t2'), ApexTestResultOutcome.Fail),
        flowTest('t3', asyncRef('t3'))
      ]);

      await flowCoverage.attachCoverage(result, true, true);

      expect(result.summary.flowTestRunCoverage).to.equal('50%');
    });

    it('leaves flowTestRunCoverage unset when no test has coverage', async () => {
      respond({ Flow: flows });
      const result = raw([flowTest('t1', asyncRef('t1'))]);

      await flowCoverage.attachCoverage(result, true, true);

      expect(result.summary.flowTestRunCoverage).to.be.undefined;
    });

    it('reports unavailable without querying when the API version is older than 69.0', async () => {
      flowCoverage = new FlowCoverage({
        tooling: { query },
        getApiVersion: () => '68.0'
      } as unknown as Connection);
      const result = raw([flowTest('t1', asyncRef('t1'))]);

      await flowCoverage.attachCoverage(result, true, true);

      expect(query.called).to.be.false;
      expect(result.tests[0].flowCoverage).to.deep.equal({
        status: 'unavailable',
        unavailableReason: 'Flow coverage requires API version 69.0 or later'
      });
      expect(result.tests[0].flowRef).to.be.undefined;
      expect(result.summary.flowTestRunCoverage).to.be.undefined;
    });

    it('queries in batches of 500 ids and combines the results', async () => {
      const ids = Array.from({ length: 501 }, (_, i) => `t${i}`);
      respond({
        Flow: flows,
        FlowTestCoverage: [
          row({
            FlowTestId: 't0',
            FlowVersionId: 'v1',
            NumElementsCovered: 1,
            NumElementsNotCovered: 3
          }),
          row({
            FlowTestId: 't500',
            FlowVersionId: 'v1',
            NumElementsCovered: 2,
            NumElementsNotCovered: 2
          })
        ]
      });
      const result = raw(ids.map((id) => flowTest(id, asyncRef(id))));

      await flowCoverage.attachCoverage(result, true, true);

      const coverageQueries = query
        .getCalls()
        .map((c) => c.args[0] as string)
        .filter((q) => q.includes('FROM FlowTestCoverage '));
      expect(coverageQueries).to.have.lengthOf(2);
      expect(coverageQueries[0].match(/'t\d+'/g)).to.have.lengthOf(500);
      expect(coverageQueries[1].match(/'t\d+'/g)).to.have.lengthOf(1);
      expect(result.tests[0].flowCoverage).to.include({
        status: 'available',
        percentage: '25%'
      });
      expect(result.tests[500].flowCoverage).to.include({
        status: 'available',
        percentage: '50%'
      });
      expect(result.tests[1].flowCoverage).to.include({
        status: 'unavailable'
      });
    });

    it('makes no queries when code coverage is off', async () => {
      const result = raw([flowTest('t1', asyncRef('t1'))]);

      await flowCoverage.attachCoverage(result, false, true);

      expect(query.called).to.be.false;
      expect(result.tests[0].flowCoverage).to.be.undefined;
      expect(result.tests[0].flowRef).to.be.undefined;
    });
  });

  describe('sync', () => {
    const lookups = {
      FlowTest: [{ Id: 't1', DeveloperName: 'myTest' }],
      Flow: [
        { Id: 'v1', VersionNumber: 1, Definition: { DeveloperName: 'F1' } },
        { Id: 'v9', VersionNumber: 9, Definition: { DeveloperName: 'Other' } }
      ]
    };

    it('finds fresh coverage for the matching flow', async () => {
      respond({
        ...lookups,
        FlowTestCoverage: [
          row({
            FlowTestId: 't1',
            FlowVersionId: 'v9',
            NumElementsCovered: 4,
            NumElementsNotCovered: 0
          }),
          row({
            FlowTestId: 't1',
            FlowVersionId: 'v1',
            NumElementsCovered: 1,
            NumElementsNotCovered: 3
          })
        ]
      });
      const result = raw([flowTest('myTest', {})]);

      await flowCoverage.attachCoverage(result, true, false, RUN_START);

      expect(result.tests[0].flowCoverage.flowVersionId).to.equal('v1');
      expect(result.tests[0].flowCoverage.percentage).to.equal('25%');
    });

    describe('namespaces', () => {
      const namespaced = {
        FlowTest: [
          { Id: 't1', DeveloperName: 'myTest', NamespacePrefix: null },
          { Id: 't2', DeveloperName: 'myTest', NamespacePrefix: 'ns' }
        ],
        Flow: [
          {
            Id: 'v1',
            VersionNumber: 1,
            Definition: { DeveloperName: 'F1', NamespacePrefix: null }
          },
          {
            Id: 'v2',
            VersionNumber: 2,
            Definition: { DeveloperName: 'F1', NamespacePrefix: 'ns' }
          }
        ],
        FlowTestCoverage: [
          row({
            FlowTestId: 't1',
            FlowVersionId: 'v1',
            NumElementsCovered: 1,
            NumElementsNotCovered: 3
          }),
          row({
            FlowTestId: 't2',
            FlowVersionId: 'v2',
            NumElementsCovered: 3,
            NumElementsNotCovered: 1
          })
        ]
      };

      it('uses the coverage of the namespaced flow, not a same-named flow without a namespace', async () => {
        respond(namespaced);
        const result = raw([flowTest('myTest', { flowNamespace: 'ns' })]);

        await flowCoverage.attachCoverage(result, true, false, RUN_START);

        expect(result.tests[0].flowCoverage.flowVersionId).to.equal('v2');
        expect(result.tests[0].flowCoverage.percentage).to.equal('75%');
      });

      it('uses the coverage of the flow without a namespace, not a same-named namespaced flow', async () => {
        respond(namespaced);
        const result = raw([flowTest('myTest', { flowNamespace: null })]);

        await flowCoverage.attachCoverage(result, true, false, RUN_START);

        expect(result.tests[0].flowCoverage.flowVersionId).to.equal('v1');
        expect(result.tests[0].flowCoverage.percentage).to.equal('25%');
      });
    });

    it('reports unavailable when coverage is marked stale', async () => {
      respond({
        ...lookups,
        FlowTestCoverage: [
          row({
            FlowTestId: 't1',
            FlowVersionId: 'v1',
            NumElementsCovered: 1,
            NumElementsNotCovered: 3,
            IsStale: true
          })
        ]
      });
      const result = raw([flowTest('myTest', {})]);

      await flowCoverage.attachCoverage(result, true, false, RUN_START);

      expect(result.tests[0].flowCoverage.status).to.equal('unavailable');
    });

    it('reports unavailable when coverage was not updated by the run', async () => {
      respond({
        ...lookups,
        FlowTestCoverage: [
          row({
            FlowTestId: 't1',
            FlowVersionId: 'v1',
            NumElementsCovered: 1,
            NumElementsNotCovered: 3,
            LastModifiedDate: OLD
          })
        ]
      });
      const result = raw([flowTest('myTest', {})]);

      await flowCoverage.attachCoverage(result, true, false, RUN_START);

      expect(result.tests[0].flowCoverage.status).to.equal('unavailable');
    });
  });
});
