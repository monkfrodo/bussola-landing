import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { onRequestGet, onRequestPost } from '../functions/api/webhook.js'

const env = { RESEND_API_KEY: 're_test_key' }

const call = (body, e = env, query = '') =>
  onRequestPost({
    env: e,
    request: new Request(`https://bussola.example/api/webhook${query}`, {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  })

let fetchMock

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'email_1' }), { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('approved purchase', () => {
  it('sends the welcome email through Resend', async () => {
    const res = await call({ event: 'approved_purchase', customer: { email: 'ana@exemplo.com', name: 'Ana' } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, id: 'email_1' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.resend.com/emails')
    expect(init.method).toBe('POST')
    expect(init.headers.Authorization).toBe('Bearer re_test_key')
    const sent = JSON.parse(init.body)
    expect(sent.to).toEqual(['ana@exemplo.com'])
    expect(sent.from).toContain('kevin@somosintegros.com.br')
    expect(sent.subject).toContain('Bússola')
    expect(sent.html).toContain('<!DOCTYPE html>')
    expect(sent.html).toContain('chat.whatsapp.com')
  })

  it.each(['payment_approved', 'approved_purchase', 'completed_purchase', 'payment_confirmed'])(
    'handles the %s event',
    async (event) => {
      expect((await call({ event, customer: { email: 'a@b.com' } })).status).toBe(200)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    },
  )

  it('accepts the event in type or eventType', async () => {
    expect((await call({ type: 'approved_purchase', customer: { email: 'a@b.com' } })).status).toBe(200)
    expect((await call({ eventType: 'approved_purchase', customer: { email: 'a@b.com' } })).status).toBe(200)
  })

  it('processes a payload with no event field', async () => {
    expect((await call({ customer: { email: 'a@b.com' } })).status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('ignored events', () => {
  it.each(['refunded_purchase', 'abandoned_checkout', 'pix_created', 'chargeback'])(
    'ignores %s and sends nothing',
    async (event) => {
      const res = await call({ event, customer: { email: 'a@b.com' } })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ignored: true, event })
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )
})

describe('customer extraction', () => {
  it.each([
    ['customer', { customer: { email: 'x@y.com' } }],
    ['payer', { payer: { email: 'x@y.com' } }],
    ['subscriber', { subscriber: { emailAddress: 'x@y.com' } }],
    ['email_address', { customer: { email_address: 'x@y.com' } }],
    ['top-level email', { email: 'x@y.com' }],
  ])('finds the email in %s', async (_label, body) => {
    expect((await call({ event: 'approved_purchase', ...body })).status).toBe(200)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).to).toEqual(['x@y.com'])
  })

  it.each([{}, { customer: {} }, { customer: { email: '' } }, { customer: { email: 'sem-arroba' } }])(
    'rejects a payload without a valid email: %j',
    async (body) => {
      const res = await call({ event: 'approved_purchase', ...body })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'valid email is required' })
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )
})

describe('failures', () => {
  it('returns 500 with the Resend message when Resend rejects the email', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ message: 'domínio não verificado' }), { status: 403 }))
    const res = await call({ event: 'approved_purchase', customer: { email: 'a@b.com' } })
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'domínio não verificado' })
  })

  it('returns 500 when Resend is unreachable', async () => {
    fetchMock.mockRejectedValue(new Error('rede caiu'))
    const res = await call({ event: 'approved_purchase', customer: { email: 'a@b.com' } })
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'rede caiu' })
  })

  it('returns 500 for a body that is not JSON', async () => {
    expect((await call('nao-e-json')).status).toBe(500)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('answers GET with 405', async () => {
    expect((await onRequestGet()).status).toBe(405)
  })
})

describe('webhook secret', () => {
  const payload = { event: 'approved_purchase', customer: { email: 'qualquer@pessoa.com' } }
  const withSecret = { ...env, WEBHOOK_SECRET: 's3gredo-de-teste' }

  it('accepts calls when WEBHOOK_SECRET is not configured (compatibility)', async () => {
    const res = await call(payload)
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect((await call(payload, { ...env, WEBHOOK_SECRET: '' })).status).toBe(200)
  })

  it('returns 401 without the secret and never calls Resend', async () => {
    const res = await call(payload, withSecret)
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'unauthorized' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['?secret=errado', '?secret=', '?secret=s3gredo-de-teste-', '?secret=s3gredo-de-test', '?other=s3gredo-de-teste'])(
    'returns 401 for %s and never calls Resend',
    async (query) => {
      const res = await call(payload, withSecret, query)
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'unauthorized' })
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it('returns 401 before reading the body (even if the body is not JSON)', async () => {
    expect((await call('nao-e-json', withSecret)).status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('accepts the right secret and sends the email', async () => {
    const res = await call(payload, withSecret, '?secret=s3gredo-de-teste')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, id: 'email_1' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps answering GET with 405', async () => {
    expect((await onRequestGet()).status).toBe(405)
  })
})
