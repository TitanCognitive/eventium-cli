/**
 * Tool registry and input validation.
 *
 * The model's tool arguments are untrusted input: it hallucinates field names,
 * sends a string where a number belongs and omits required keys. Validating
 * here means every tool's `run` can trust its input, and a bad call becomes a
 * `tool_result` the model can learn from rather than a thrown exception that
 * kills the turn.
 */

import type { JSONSchema, Tool, ToolSpec } from '../types.js';

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool): this {
    if (this.tools.has(tool.name)) {
      throw new Error(`Duplicate tool registration: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
    return this;
  }

  registerAll(tools: readonly Tool[]): this {
    for (const tool of tools) this.register(tool);
    return this;
  }

  /** Replace a tool, used when MCP discovery refreshes dynamic tools. */
  replace(tool: Tool): this {
    this.tools.set(tool.name, tool);
    return this;
  }

  remove(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): Tool[] {
    return [...this.tools.values()].sort((left, right) => left.name.localeCompare(right.name));
  }

  /** The declaration sent to the gateway. */
  specs(): ToolSpec[] {
    return this.list().map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    }));
  }
}

export interface ValidationIssue {
  path: string;
  message: string;
}

/**
 * Validate `value` against `schema`.
 *
 * A deliberately small subset of JSON Schema: `type`, `properties`,
 * `required`, `items`, `enum`. That is the whole vocabulary the tool schemas
 * here use, and a full validator would be a dependency carrying far more
 * surface than the problem needs.
 */
export function validateInput(schema: JSONSchema, value: unknown): ValidationIssue[] {
  return validateNode(schema, value, '');
}

function validateNode(schema: JSONSchema, value: unknown, path: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const label = path === '' ? 'input' : path;

  if (schema.enum && Array.isArray(schema.enum)) {
    if (!schema.enum.includes(value as never)) {
      issues.push({
        path: label,
        message: `must be one of ${schema.enum.map((entry) => JSON.stringify(entry)).join(', ')}`,
      });
      return issues;
    }
  }

  switch (schema.type) {
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        issues.push({ path: label, message: 'must be an object' });
        return issues;
      }
      const record = value as Record<string, unknown>;
      for (const key of schema.required ?? []) {
        if (!(key in record) || record[key] === undefined || record[key] === null) {
          issues.push({ path: joinPath(path, key), message: 'is required' });
        }
      }
      for (const [key, childSchema] of Object.entries(schema.properties ?? {})) {
        if (key in record && record[key] !== undefined && record[key] !== null) {
          issues.push(...validateNode(childSchema, record[key], joinPath(path, key)));
        }
      }
      return issues;
    }
    case 'array': {
      if (!Array.isArray(value)) {
        issues.push({ path: label, message: 'must be an array' });
        return issues;
      }
      if (schema.items) {
        value.forEach((entry, index) => {
          issues.push(...validateNode(schema.items!, entry, `${path}[${index}]`));
        });
      }
      return issues;
    }
    case 'string':
      if (typeof value !== 'string') issues.push({ path: label, message: 'must be a string' });
      return issues;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        issues.push({ path: label, message: 'must be an integer' });
      }
      return issues;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        issues.push({ path: label, message: 'must be a number' });
      }
      return issues;
    case 'boolean':
      if (typeof value !== 'boolean') issues.push({ path: label, message: 'must be a boolean' });
      return issues;
    default:
      return issues;
  }
}

function joinPath(parent: string, key: string): string {
  return parent === '' ? key : `${parent}.${key}`;
}

export function formatIssues(issues: readonly ValidationIssue[]): string {
  return issues.map((issue) => `${issue.path} ${issue.message}`).join('; ');
}
