import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalize, InvalidInputError } from '@koreshield/approvalkit';

await test('canonical form sorts object keys recursively and preserves array order', () => {
  assert.equal(canonicalize({ z: [3, { b: true, a: null }], a: 'text' }), '{"a":"text","z":[3,{"a":null,"b":true}]}');
  assert.notEqual(canonicalize([1, 2]), canonicalize([2, 1]));
  assert.notEqual(canonicalize('\u00e9'), canonicalize('e\u0301'));
  assert.equal(canonicalize(JSON.parse('{"__proto__":{"x":1}}')), '{"__proto__":{"x":1}}');
});

await test('rejects values JSON.stringify would discard, coerce, or evaluate', () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  let getterCalls = 0;
  const accessor = { get x() { getterCalls++; return 1; } };
  const decorated = [1];
  Object.defineProperty(decorated, 'extra', { value: 1 });
  const invalid: unknown[] = [undefined, NaN, Infinity, -Infinity, -0, 2 ** 53, 1n, Symbol('x'), () => 1,
    new Date(), new Map(), /x/, cycle, [undefined], { x: undefined }, Array(2), decorated,
    accessor, Object.defineProperty({}, 'hidden', { value: 1 }), { [Symbol('x')]: 1 }, '\ud800', { '\udfff': 1 }];
  for (const value of invalid) assert.throws(() => canonicalize(value), InvalidInputError);
  assert.equal(getterCalls, 0);
});

await test('resource limits reject excessive size, depth, and nodes', () => {
  assert.throws(() => canonicalize('x'.repeat(65536)), InvalidInputError);
  assert.throws(() => canonicalize('😀'.repeat(20000)), InvalidInputError);
  assert.throws(() => canonicalize(Array<null>(10001).fill(null)), InvalidInputError);
  let deep: unknown = null;
  for (let i = 0; i < 34; i++) deep = [deep];
  assert.throws(() => canonicalize(deep), InvalidInputError);
});
