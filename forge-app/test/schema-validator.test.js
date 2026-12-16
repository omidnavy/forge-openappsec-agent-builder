import test from 'node:test';
import assert from 'node:assert/strict';
import { validateJsonSchema } from '../src/schema-validator.js';

test('validates scalar types, type unions, const and enum values', () => {
  assert.equal(validateJsonSchema(null, { type: ['object', 'null'] }).valid, true);
  assert.equal(validateJsonSchema({ enabled: true }, { type: 'object' }).valid, true);
  assert.equal(validateJsonSchema(3, { type: 'integer', minimum: 2 }).valid, true);
  assert.equal(validateJsonSchema('x', { type: 'string', enum: ['x', 'y'] }).valid, true);
  assert.equal(validateJsonSchema({ a: 1, b: 2 }, { const: { b: 2, a: 1 } }).valid, true);
  assert.equal(validateJsonSchema('z', { enum: ['x', 'y'] }).valid, false);
});

test('compares JSON objects structurally for const, enum and uniqueItems', () => {
  const schema = {
    type: 'array',
    uniqueItems: true,
    items: { type: 'object', enum: [{ name: 'provider', version: 1 }] },
  };
  const duplicate = [{ name: 'provider', version: 1 }, { version: 1, name: 'provider' }];
  const result = validateJsonSchema(duplicate, schema);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes('items must be unique')));
  assert.equal(validateJsonSchema([{ version: 1, name: 'provider' }], schema).valid, true);
});

test('validates required properties and rejects unknown properties', () => {
  const schema = {
    type: 'object',
    required: ['name'],
    properties: { name: { type: 'string', minLength: 1 } },
    additionalProperties: false,
  };
  assert.equal(validateJsonSchema({ name: 'forge' }, schema).valid, true);
  const result = validateJsonSchema({ extra: true }, schema);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes('$.name: is required')));
  assert.ok(result.errors.some((error) => error.includes('$.extra: unknown property')));
});

test('validates additional properties against a schema when allowed by a schema object', () => {
  const schema = {
    type: 'object',
    properties: { fixed: { type: 'boolean' } },
    additionalProperties: { type: 'integer', minimum: 1 },
  };
  assert.equal(validateJsonSchema({ fixed: true, count: 2 }, schema).valid, true);
  assert.equal(validateJsonSchema({ fixed: true, count: 0 }, schema).valid, false);
});

test('validates array item rules and Unicode code-point string length', () => {
  const schema = { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', minLength: 2, pattern: '^.' } };
  assert.equal(validateJsonSchema(['😀x'], schema).valid, true);
  assert.equal(validateJsonSchema(['x'], schema).valid, false);
  assert.equal(validateJsonSchema([], schema).valid, false);
});

test('reports minimum, pattern, and invalid type constraints', () => {
  const schema = {
    type: 'object',
    properties: {
      count: { type: 'integer', minimum: 4 },
      id: { type: 'string', pattern: '^[a-z]+$' },
      active: { type: 'boolean' },
    },
  };
  const result = validateJsonSchema({ count: 2, id: 'NOT-VALID', active: 'yes' }, schema);
  assert.equal(result.valid, false);
  assert.equal(result.errors.length, 3);
});
