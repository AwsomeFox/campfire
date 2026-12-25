import { createHash, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import request from 'supertest';

/** Approve a connected app as a signed-in DM, for all their campaigns, and return its access token. */
export async function connectApp(server: Server, person: ReturnType<typeof request.agent>): Promise<string> {
  const redirect_uri = 'https://app.example/callback';
  const verifier = randomBytes(32).toString('base64url');
  const { body: app } = await request(server)
    .post('/oauth/register')
    .send({ client_name: 'Limits app', redirect_uris: [redirect_uri], token_endpoint_auth_method: 'none' })
    .expect(201);
  const page = await person
    .get('/oauth/authorize')
    .query({
      response_type: 'code',
      client_id: app.client_id,
      redirect_uri,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })
    .expect(200);
  const hidden = Object.fromEntries(
    [...page.text.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2].replace(/&amp;/g, '&')]),
  );
  const approved = await person
    .post('/oauth/authorize')
    .type('form')
    .send({ ...hidden, campaign_id: 'all', role: 'dm', decision: 'approve' })
    .expect(200);
  const code = /[?&;]code=(cf_oac_[\w-]+)/.exec(approved.text)![1];
  const issued = await request(server)
    .post('/oauth/token')
    .type('form')
    .send({ grant_type: 'authorization_code', code, redirect_uri, client_id: app.client_id, code_verifier: verifier })
    .expect(200);
  return issued.body.access_token;
}
