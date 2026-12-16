/** A dependency-free validator for the JSON Schema subset used by Forge manifests. */
function matchesType(value, type) {
  switch (type) {
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return false;
  }
}

function jsonEqual(left, right) {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((item, index) => jsonEqual(item, right[index]));
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]));
}

export function validateJsonSchema(value, schema) {
  const errors = [];
  function visit(current, rule, path) {
    if (rule.const !== undefined && !jsonEqual(current, rule.const)) {
      errors.push(`${path}: must equal ${JSON.stringify(rule.const)}`);
    }
    if (rule.enum && !rule.enum.some((candidate) => jsonEqual(current, candidate))) {
      errors.push(`${path}: must be one of ${rule.enum.join(', ')}`);
    }

    const types = rule.type === undefined ? [] : (Array.isArray(rule.type) ? rule.type : [rule.type]);
    let type = rule.type;
    if (types.length) {
      type = types.find((candidate) => matchesType(current, candidate));
      if (!type) {
        const labels = { object: 'an object', array: 'an array', string: 'a string', integer: 'an integer', number: 'a number', boolean: 'a boolean', null: 'null' };
        const expected = types.map((candidate) => labels[candidate] || candidate).join(' or ');
        errors.push(`${path}: must be ${expected}`);
        return;
      }
    }

    if (type === 'object') {
      if (rule.required) {
        for (const key of rule.required) {
          if (!Object.hasOwn(current, key)) errors.push(`${path}.${key}: is required`);
        }
      }
      const properties = rule.properties || {};
      if (rule.additionalProperties === false) {
        for (const key of Object.keys(current)) {
          if (!Object.hasOwn(properties, key)) errors.push(`${path}.${key}: unknown property`);
        }
      } else if (rule.additionalProperties && typeof rule.additionalProperties === 'object') {
        for (const [key, child] of Object.entries(current)) {
          if (!Object.hasOwn(properties, key)) visit(child, rule.additionalProperties, `${path}.${key}`);
        }
      }
      for (const [key, childRule] of Object.entries(properties)) {
        if (Object.hasOwn(current, key)) visit(current[key], childRule, `${path}.${key}`);
      }
      return;
    }
    if (type === 'array') {
      if (rule.minItems !== undefined && current.length < rule.minItems) errors.push(`${path}: must contain at least ${rule.minItems} item(s)`);
      if (rule.uniqueItems && current.some((item, index) => current.slice(0, index).some((previous) => jsonEqual(previous, item)))) errors.push(`${path}: items must be unique`);
      if (rule.items) current.forEach((item, index) => visit(item, rule.items, `${path}[${index}]`));
      return;
    }
    if (type === 'string') {
      if (rule.minLength !== undefined && [...current].length < rule.minLength) errors.push(`${path}: must not be empty`);
      if (rule.pattern && !new RegExp(rule.pattern).test(current)) errors.push(`${path}: has an invalid format`);
      return;
    }
    if (type === 'integer' || type === 'number') {
      if (rule.minimum !== undefined && current < rule.minimum) errors.push(`${path}: must be at least ${rule.minimum}`);
      return;
    }
  }
  visit(value, schema, '$');
  return { valid: errors.length === 0, errors };
}
