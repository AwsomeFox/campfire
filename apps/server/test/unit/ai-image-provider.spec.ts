import { describe, it, expect } from '@jest/globals';
import { OpenAiImageProvider } from '../../src/modules/ai-dm/providers/openai-image-provider';
import { MockImageProvider } from '../../src/modules/ai-dm/providers/mock-image-provider';
import { AiProviderError } from '../../src/modules/ai-dm/providers/errors';
import { jsonResponse, errorResponse, fakeFetch } from './ai-provider-fixtures';

/** A 1×1 PNG the fake image endpoint returns as base64. */
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function sentBody(init: { body?: string }): Record<string, unknown> {
  return init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
}

/**
 * OpenAI-compatible IMAGE adapter (#410). Driven against recorded fixtures via an injected
 * fake fetch — never the network. Covers request mapping (prompt/size/n/model + auth),
 * base64 decoding to real bytes, and error classification.
 */
describe('OpenAiImageProvider (#410)', () => {
  it('POSTs /images/generations with prompt, size, n, and configured auth/endpoint, with NO response_format for a current GPT-Image model (#2217)', async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse({ data: [{ b64_json: TINY_PNG_B64 }], usage: { total_tokens: 3 }, model: 'gpt-image-2.5-flare', size: '1024x1024' }));
    const p = new OpenAiImageProvider({ apiKey: 'sk-img', baseUrl: 'https://proxy.local/v1', model: 'gpt-image-2.5-flare', fetchImpl });
    const res = await p.generateImage({ prompt: 'a dungeon', n: 1, width: 1024, height: 1024, model: 'gpt-image-2.5-flare' });

    expect(calls[0].url).toBe('https://proxy.local/v1/images/generations');
    expect(calls[0].init.headers.authorization).toBe('Bearer sk-img');
    const body = sentBody(calls[0].init);
    expect(body.prompt).toBe('a dungeon');
    expect(body.size).toBe('1024x1024');
    expect(body.n).toBe(1);
    // Issue #2217: `response_format` is a legacy DALL-E parameter — current GPT-Image models
    // reject it outright with a 400 "Unknown parameter" error, so it must not be sent.
    expect(body.response_format).toBeUndefined();

    expect(res.images).toHaveLength(1);
    expect(res.images[0].mime).toBe('image/png');
    expect(res.images[0].bytes.length).toBeGreaterThan(0);
    expect(res.images[0].width).toBe(1024);
    expect(res.images[0].height).toBe(1024);
    expect(res.usage.imageCount).toBe(1);
    expect(res.usage.tokensUsed).toBe(3);
    expect(res.model).toBe('gpt-image-2.5-flare');
  });

  it('still sends response_format=b64_json for a legacy dall-e-* model id (#2217)', async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse({ data: [{ b64_json: TINY_PNG_B64 }] }));
    const p = new OpenAiImageProvider({ apiKey: 'sk-img', model: 'dall-e-3', fetchImpl });
    await p.generateImage({ prompt: 'a dungeon', n: 1, width: 1024, height: 1024, model: 'dall-e-3' });

    const body = sentBody(calls[0].init);
    expect(body.response_format).toBe('b64_json');
  });

  it('never sends a size below the documented GPT-Image minimum, even for an exact 512x512 or 256x256 request, on a current GPT-Image model (#2217)', async () => {
    // developers.openai.com/api/reference/resources/images/methods/generate: Sunburst/Flare's
    // custom-size rule requires 655,360-8,294,400 total pixels. 512x512 (262,144px) and
    // 256x256 (65,536px) are both below that floor and are not documented as accepted by a
    // current GPT-Image model, even though they appear in the API's overall `size` enum
    // (shared with the retired DALL-E family, which did accept them natively).
    for (const requested of [
      { width: 512, height: 512 },
      { width: 256, height: 256 },
    ]) {
      const { fetchImpl, calls } = fakeFetch(jsonResponse({ data: [{ b64_json: TINY_PNG_B64 }], size: '1024x1024' }));
      const p = new OpenAiImageProvider({ apiKey: 'k', model: 'gpt-image-2.5-flare', fetchImpl });
      const res = await p.generateImage({ prompt: 'x', n: 1, width: requested.width, height: requested.height });
      expect(sentBody(calls[0].init).size).toBe('1024x1024');
      // Stored dimensions must reflect what was actually rendered (1024x1024), not the
      // originally-requested (and never-sent) 512x512/256x256.
      expect(res.images[0].width).toBe(1024);
      expect(res.images[0].height).toBe(1024);
    }
  });

  it('still accepts an exact 512x512/256x256 request for a legacy dall-e-* model (#2217)', async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse({ data: [{ b64_json: TINY_PNG_B64 }] }));
    const p = new OpenAiImageProvider({ apiKey: 'k', model: 'dall-e-2', fetchImpl });
    await p.generateImage({ prompt: 'x', n: 1, width: 512, height: 512, model: 'dall-e-2' });
    expect(sentBody(calls[0].init).size).toBe('512x512');
  });

  it('never sends the campaign chat model id: falls back to the adapter default when the request omits `model` (#2217)', async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse({ data: [{ b64_json: TINY_PNG_B64 }] }));
    // Mirrors createAiImageProvider's wiring: the adapter's configured `model` is the
    // image-specific default, never a chat-completion model id like "gpt-5.6-terra".
    const p = new OpenAiImageProvider({ apiKey: 'sk-img', model: 'gpt-image-2.5-flare', fetchImpl });
    await p.generateImage({ prompt: 'a ranger', n: 1, width: 1024, height: 1024 });

    const body = sentBody(calls[0].init);
    expect(body.model).toBe('gpt-image-2.5-flare');
  });

  it('snaps an arbitrary requested size to the closest SAME-ORIENTATION value the API accepts (#2217)', async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse({ data: [{ b64_json: TINY_PNG_B64 }] }));
    const p = new OpenAiImageProvider({ apiKey: 'k', model: 'gpt-image-2.5-flare', fetchImpl });
    // 1500x1000 is NOT a valid `size` enum value and would 400 verbatim; its aspect ratio
    // (1.5) is an exact match for the "1536x1024" landscape size, which must win over any
    // square candidate even though a square is closer in raw area.
    await p.generateImage({ prompt: 'x', n: 1, width: 1500, height: 1000 });
    expect(sentBody(calls[0].init).size).toBe('1536x1024');
  });

  it('breaks an aspect-ratio tie among the square sizes by closest area, for a legacy dall-e-* model (#2217)', async () => {
    const { fetchImpl, calls } = fakeFetch(jsonResponse({ data: [{ b64_json: TINY_PNG_B64 }] }));
    const p = new OpenAiImageProvider({ apiKey: 'k', model: 'dall-e-2', fetchImpl });
    // 700x700 is square but not an exact enum match; for dall-e-2 all three square sizes
    // (256/512/1024) tie on aspect ratio, so area breaks the tie — 512x512 is closer to
    // 700x700 than 1024x1024 is. (On a current GPT-Image model, 512/256 are unavailable and
    // this would resolve to 1024x1024 instead — see the dedicated test above.)
    await p.generateImage({ prompt: 'x', n: 1, width: 700, height: 700, model: 'dall-e-2' });
    expect(sentBody(calls[0].init).size).toBe('512x512');
  });

  it('stores the size the provider actually rendered, not just what was requested (#2217)', async () => {
    // The provider substitutes a different size than requested (e.g. "auto" resolution, or a
    // model-specific rounding) — the returned image dimensions must reflect that truthfully.
    const { fetchImpl } = fakeFetch(jsonResponse({ data: [{ b64_json: TINY_PNG_B64 }], size: '1536x1024' }));
    const p = new OpenAiImageProvider({ apiKey: 'k', model: 'gpt-image-2.5-flare', fetchImpl });
    const res = await p.generateImage({ prompt: 'x', n: 1, width: 1024, height: 1024 });
    expect(res.images[0].width).toBe(1536);
    expect(res.images[0].height).toBe(1024);
  });

  it('throws when the provider returns no image data', async () => {
    const { fetchImpl } = fakeFetch(jsonResponse({ data: [] }));
    const p = new OpenAiImageProvider({ apiKey: 'k', model: 'm', fetchImpl });
    await expect(p.generateImage({ prompt: 'x', n: 1, width: 256, height: 256, model: 'm' })).rejects.toBeInstanceOf(
      AiProviderError,
    );
  });

  it('classifies a 401 as an auth error', async () => {
    const { fetchImpl } = fakeFetch(errorResponse(401, 'unauthorized'));
    const p = new OpenAiImageProvider({ apiKey: 'bad', model: 'm', fetchImpl });
    await expect(p.generateImage({ prompt: 'x', n: 1, width: 256, height: 256, model: 'm' })).rejects.toMatchObject({
      kind: 'auth',
    });
  });
});

describe('MockImageProvider (#410)', () => {
  it('returns n real PNG images and records the request', async () => {
    const mock = new MockImageProvider();
    const res = await mock.generateImage({ prompt: 'brief', n: 3, width: 640, height: 480, model: 'x' });
    expect(res.images).toHaveLength(3);
    expect(res.images.every((i) => i.mime === 'image/png' && i.bytes.length > 0)).toBe(true);
    expect(mock.received[0]).toMatchObject({ prompt: 'brief', n: 3, width: 640, height: 480 });
  });

  it('throws the configured error to drive fallback tests', async () => {
    const mock = new MockImageProvider({ throwError: new Error('boom') });
    await expect(mock.generateImage({ prompt: 'x', n: 1, width: 256, height: 256, model: 'x' })).rejects.toThrow('boom');
  });
});
