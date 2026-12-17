/*
 * Copyright (c) 2020, salesforce.com, inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 */
import { AuthInfo, Connection } from '@salesforce/core';
import { MockTestOrgData, TestContext } from '@salesforce/core/testSetup';
import { expect } from 'chai';
import { createSandbox, SinonSandbox } from 'sinon';
import * as utils from '../../src/tests/utils';
import { CodeCoverage } from '../../src/tests/codeCoverage';
import { TestResultRaw } from '../../src/tests/types';
import {
  getBufferSize,
  getJsonIndent,
  resetLimitsForTesting
} from '../../src/tests/utils';

let mockConnection: Connection;
let sandboxStub: SinonSandbox;
const testData = new MockTestOrgData();

describe('Query Namespaces', async () => {
  const $$ = new TestContext();

  beforeEach(async () => {
    sandboxStub = createSandbox();
    await $$.stubAuths(testData);
    // Stub retrieveMaxApiVersion to get over "Domain Not Found: The org cannot be found" error
    sandboxStub
      .stub(Connection.prototype, 'retrieveMaxApiVersion')
      .resolves('50.0');
    mockConnection = await Connection.create({
      authInfo: await AuthInfo.create({
        username: testData.username
      })
    });
    sandboxStub
      .stub(mockConnection, 'instanceUrl')
      .get(() => 'https://na139.salesforce.com');
  });

  afterEach(() => {
    sandboxStub.restore();
  });

  it('should query for installed packages and namespaced orgs', async () => {
    const queryStub = sandboxStub
      .stub(mockConnection, 'query')
      //@ts-ignore
      .resolves({ records: [{ NamespacePrefix: 'myNamespace' }] });
    await utils.queryNamespaces(mockConnection);
    expect(queryStub.calledTwice).to.be.true;
  });

  it('should output set of namespaces from both queries', async () => {
    const queryStub = sandboxStub.stub(mockConnection, 'query');
    queryStub
      .onFirstCall()
      //@ts-ignore
      .resolves({
        records: [
          { NamespacePrefix: 'myNamespace' },
          { NamespacePrefix: 'otherNamespace' }
        ]
      });
    //@ts-ignore
    queryStub.onSecondCall().resolves({
      records: [{ NamespacePrefix: 'otherNamespace' }]
    });

    const namespaces = await utils.queryNamespaces(mockConnection);
    expect(queryStub.calledTwice).to.be.true;
    expect(namespaces).to.deep.equal([
      { installedNs: false, namespace: 'otherNamespace' },
      { installedNs: true, namespace: 'myNamespace' },
      { installedNs: true, namespace: 'otherNamespace' }
    ]);
  });
});

describe('getJsonIndent', () => {
  beforeEach(() => {
    resetLimitsForTesting();
  });
  it('should return the integer value of the environment variable when it is set and is an integer', () => {
    process.env.SF_APEX_RESULTS_JSON_INDENT = '4';
    const result = getJsonIndent();
    expect(result).to.equal(4);
  });

  it('should return undefined when the environment variable is not set or is not an integer', () => {
    process.env.SF_APEX_RESULTS_JSON_INDENT = 'not an integer';
    const result = getJsonIndent();
    expect(result).to.be.undefined;
  });
});

describe('getBufferSize', () => {
  beforeEach(() => {
    resetLimitsForTesting();
  });
  it('should return the integer value of the environment variable when it is set and is an integer', () => {
    process.env.SF_APEX_JSON_BUFFER_SIZE = '512';
    const result = getBufferSize();
    expect(result).to.equal(512);
  });

  it('should return 256 when the environment variable is not set or is not an integer', () => {
    process.env.SF_APEX_JSON_BUFFER_SIZE = 'not an integer';
    const result = getBufferSize();
    expect(result).to.equal(256);
  });
});

describe('flow test categories and Apex coverage', () => {
  const makeResult = (categories: string[]): TestResultRaw =>
    ({
      summary: {},
      tests: categories.map((category, i) => ({
        category,
        apexClass: { id: `id${i}` }
      }))
    }) as unknown as TestResultRaw;

  const coverageStub = () => ({
    getPerClassCodeCoverage: createSandbox().stub().resolves(new Map()),
    getAggregateCodeCoverage: createSandbox().stub().resolves({
      codeCoverageResults: [],
      totalLines: 0,
      coveredLines: 0
    }),
    getOrgWideCoverage: createSandbox().stub().resolves('0%')
  });

  it('treats the lowercase flowtesting namespace as Flow', () => {
    expect(utils.computeTestCategory('flowtesting')).to.equal('Flow');
    expect(utils.computeTestCategory('FlowTesting.MyFlow')).to.equal('Flow');
    expect(utils.computeTestCategory('flowtestingfoo')).to.equal('Apex');
    expect(utils.computeTestCategory(null)).to.equal('Apex');
  });

  it('skips Apex coverage for a flow-only run', async () => {
    const cov = coverageStub();
    const result = makeResult(['Flow']);

    await utils.calculateCodeCoverage(
      cov as unknown as CodeCoverage,
      true,
      new Set(['id0']),
      result,
      false
    );

    expect(cov.getPerClassCodeCoverage.called).to.be.false;
    expect(cov.getAggregateCodeCoverage.called).to.be.false;
    expect(result.codecoverage).to.be.undefined;
  });

  it('excludes flow test ids when querying Apex coverage for a mixed run', async () => {
    const cov = coverageStub();
    const result = makeResult(['Apex', 'Flow']);

    await utils.calculateCodeCoverage(
      cov as unknown as CodeCoverage,
      true,
      new Set(['id0', 'id1']),
      result,
      false
    );

    expect([...cov.getPerClassCodeCoverage.firstCall.args[0]]).to.deep.equal([
      'id0'
    ]);
  });
});
