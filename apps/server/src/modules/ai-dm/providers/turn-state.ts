/**
 * What a provider must be sent back, unchanged, together with the result of an action it asked
 * for (#2231): OpenAI reasoning items, Gemini thought signatures, Claude thinking blocks.
 *
 * It is the vendor's private data and only the adapter that produced it may look inside, so it
 * travels as a sealed box:
 *  - the contents are `#private`, so JSON.stringify, a spread, a log line or an audit detail
 *    that happens to touch the surrounding message shows nothing;
 *  - it opens only for the adapter INSTANCE that sealed it. When a backup provider takes over in
 *    the middle of a turn it gets `undefined` and rebuilds the call from the neutral fields.
 */
export class AiProviderTurnState {
  readonly #owner: object;
  readonly #data: unknown;

  constructor(owner: object, data: unknown) {
    this.#owner = owner;
    this.#data = data;
  }

  /** The sealed data, or `undefined` when there is none or another provider produced it. */
  static open<T>(state: AiProviderTurnState | undefined, owner: object): T | undefined {
    return state !== undefined && state.#owner === owner ? (state.#data as T) : undefined;
  }
}

/**
 * The JSON Schema of an action as every vendor accepts it (#2231).
 *
 * Claude and OpenAI refuse the WHOLE request when any offered tool has `allOf` / `anyOf` /
 * `oneOf` at the top level of its schema, and one Campfire tool does (`declare_aoe_template`
 * describes "create needs a full template" that way). Those keywords only describe rules the
 * server checks again when the action runs, so leaving them out loses no protection.
 */
export function toolInputSchema(parameters: Record<string, unknown>): Record<string, unknown> {
  const { allOf: _allOf, anyOf: _anyOf, oneOf: _oneOf, ...schema } = parameters;
  return schema;
}
