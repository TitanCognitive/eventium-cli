/**
 * `ScriptedTransport` — a deterministic transport for tests and offline work.
 *
 * It replays a fixed list of turns. Every turn the agent loop takes consumes
 * one script entry, so a test can assert the exact sequence of tool calls, the
 * exact `tool_result` blocks that came back, and what the loop did when a tool
 * was denied — none of which is testable against a live model.
 *
 * This is not a model and it is not a fallback: it is never wired into the CLI
 * or the extension. `eventium doctor` reports the real transport's availability
 * so nothing here can be mistaken for a working gateway.
 */

import { EventiumRuntimeError } from '../errors.js';
import type {
  AgentMessage,
  ModelDescriptor,
  ModelTransport,
  TransportEvent,
  TurnRequest,
} from '../types.js';

/** One scripted turn: what the model "says" and which tools it calls. */
export interface ScriptedTurn {
  text?: string;
  toolCalls?: { id: string; name: string; input: Record<string, unknown> }[];
  stopReason?: 'end_turn' | 'tool_use' | 'max_tokens';
  usage?: { input_tokens: number; output_tokens: number };
  /** Emit a transport error instead of content. */
  error?: { code: string; message: string; retryable: boolean; reason?: string };
}

export interface ScriptedTransportOptions {
  turns: readonly ScriptedTurn[];
  models?: readonly ModelDescriptor[];
  /** Emit text one character at a time, to exercise delta handling. */
  streamCharacterByCharacter?: boolean;
}

export class ScriptedTransport implements ModelTransport {
  readonly id = 'scripted';
  readonly description = 'Deterministic scripted transport (tests only; not a model)';

  private readonly turns: readonly ScriptedTurn[];
  private readonly models: readonly ModelDescriptor[];
  private readonly streamByCharacter: boolean;
  private cursor = 0;

  /** Every request the loop made, for assertions. */
  readonly requests: TurnRequest[] = [];

  constructor(options: ScriptedTransportOptions) {
    this.turns = options.turns;
    this.models = options.models ?? [
      {
        id: 'scripted-model',
        provider: 'scripted',
        available: true,
        supports_tools: true,
        default: true,
      },
    ];
    this.streamByCharacter = options.streamCharacterByCharacter ?? false;
  }

  /** The messages of the most recent request, for assertions. */
  lastMessages(): AgentMessage[] {
    return this.requests[this.requests.length - 1]?.messages ?? [];
  }

  get consumedTurns(): number {
    return this.cursor;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [...this.models];
  }

  async *turn(request: TurnRequest): AsyncIterable<TransportEvent> {
    this.requests.push(structuredClone(request));

    const scripted = this.turns[this.cursor];
    if (!scripted) {
      throw new EventiumRuntimeError(
        `The scripted transport ran out of turns after ${this.cursor}. ` +
          'The agent loop asked for another turn than the test scripted.',
        { code: 'SCRIPT_EXHAUSTED' },
      );
    }
    this.cursor += 1;

    yield { type: 'turn_start', turn_id: `scripted-${this.cursor}`, model: request.model, provider: 'scripted' };

    if (scripted.error) {
      yield { type: 'error', ...scripted.error };
      return;
    }

    if (scripted.text !== undefined && scripted.text !== '') {
      if (this.streamByCharacter) {
        for (const character of scripted.text) {
          yield { type: 'text_delta', text: character };
        }
      } else {
        yield { type: 'text_delta', text: scripted.text };
      }
    }

    for (const call of scripted.toolCalls ?? []) {
      yield { type: 'tool_use_start', id: call.id, name: call.name };
      yield { type: 'tool_use_delta', id: call.id, partial_json: JSON.stringify(call.input) };
      yield { type: 'tool_use_end', id: call.id, name: call.name, input: call.input };
    }

    yield { type: 'usage', usage: scripted.usage ?? { input_tokens: 0, output_tokens: 0 } };

    const stopReason =
      scripted.stopReason ?? ((scripted.toolCalls?.length ?? 0) > 0 ? 'tool_use' : 'end_turn');
    yield { type: 'turn_end', stop_reason: stopReason, turn_id: `scripted-${this.cursor}` };
  }
}
