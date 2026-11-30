import { test } from 'node:test';
import assert from 'node:assert/strict';
import { metricsUrl } from './clever.ts';

test('metrics address: the member name of the app in the Network Group, underscores written as hyphens', () => {
  assert.equal(
    metricsUrl('app_1a2b3c4d-0000', 'ng_5e6f7a8b-1111'),
    'http://app-1a2b3c4d-0000.m.ng-5e6f7a8b-1111.cc-ng.cloud:8080/metrics',
  );
});
