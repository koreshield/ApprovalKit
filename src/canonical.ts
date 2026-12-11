const MAX_BYTES = 65_536;
const MAX_CONTEXT_BYTES = 8_192;
const MAX_NODES = 10_000;
const MAX_DEPTH = 32;

export class InvalidInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidInputError';
  }
}

export class IdempotencyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdempotencyConflictError';
  }
}

export function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256 || !value.isWellFormed()) {
    throw new InvalidInputError(`${field} must be a nonempty, well-formed string of at most 256 UTF-16 code units`);
  }
  return value;
}

export function boundedText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || !value.isWellFormed()) {
    throw new InvalidInputError(`${field} must be a nonempty, well-formed string of at most ${maxLength} UTF-16 code units`);
  }
  return value;
}

export function canonicalize(value: unknown, maxBytes = MAX_BYTES): string {
  const ancestors = new Set<object>();
  let nodes = 0;
  let bytes = 0;
  function emit(text: string): string {
    bytes += Buffer.byteLength(text);
    if (bytes > maxBytes) throw new InvalidInputError(`Arguments exceed ${maxBytes} encoded bytes`);
    return text;
  }
  function string(text: string): string {
    if (!text.isWellFormed() || text.length > maxBytes) throw new InvalidInputError('Invalid JSON string');
    return emit(JSON.stringify(text));
  }
  function visit(input: unknown, depth: number): string {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw new InvalidInputError('Arguments exceed structural limits');
    if (input === null) return emit('null');
    if (typeof input === 'string') return string(input);
    if (typeof input === 'boolean') return emit(String(input));
    if (typeof input === 'number') {
      if (!Number.isFinite(input) || Object.is(input, -0) || (Number.isInteger(input) && !Number.isSafeInteger(input))) {
        throw new InvalidInputError('Numbers must be finite, without negative zero or unsafe integers');
      }
      return emit(JSON.stringify(input));
    }
    if (typeof input !== 'object') throw new InvalidInputError('Arguments must contain only JSON values');
    if (ancestors.has(input)) throw new InvalidInputError('Cyclic arguments are not supported');
    const array = Array.isArray(input);
    const prototype: unknown = Object.getPrototypeOf(input);
    if (!array && prototype !== Object.prototype && prototype !== null) throw new InvalidInputError('Only plain JSON objects are supported');
    if (Object.getOwnPropertySymbols(input).length > 0) throw new InvalidInputError('Symbol properties are not supported');
    const keys = Object.getOwnPropertyNames(input);
    if (keys.length > MAX_NODES) throw new InvalidInputError('Too many properties');
    ancestors.add(input);
    try {
      const parts: string[] = [];
      if (array) {
        if (input.length > MAX_NODES || keys.length !== input.length + 1) throw new InvalidInputError('Sparse or decorated arrays are not supported');
        for (let index = 0; index < input.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
          if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new InvalidInputError('Invalid array element');
          parts.push(visit(descriptor.value, depth + 1));
        }
        emit('[' + ','.repeat(Math.max(0, parts.length - 1)) + ']');
        return '[' + parts.join(',') + ']';
      }
      for (const key of keys.sort()) {
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new InvalidInputError('Accessors and hidden properties are not supported');
        parts.push(string(key) + emit(':') + visit(descriptor.value, depth + 1));
      }
      emit('{' + ','.repeat(Math.max(0, parts.length - 1)) + '}');
      return '{' + parts.join(',') + '}';
    } finally {
      ancestors.delete(input);
    }
  }
  return visit(value, 0);
}

export function canonicalizeContext(value: unknown): string {
  return canonicalize(value, MAX_CONTEXT_BYTES);
}
