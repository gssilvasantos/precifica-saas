import { MercadoLivreApiClient, MercadoLivreAuthError, MercadoLivrePolicyBlockedError } from './mercado-livre-api.client';

// Incidente 14/12/2026 — fetchCatalogListingSummaries (multiget de /items)
// precisa distinguir 401 (recuperável com refresh) de 403 PolicyAgent
// (bloqueio de política, nenhum refresh ajuda). Este spec cobre só essa
// distinção, mockando o fetch global — mesmo padrão de olist-v3-api.client.spec.ts.
// Nenhum outro método deste client tem spec próprio hoje (dívida conhecida,
// testado indiretamente via mocks nos services consumidores).

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('MercadoLivreApiClient.fetchCatalogListingSummaries', () => {
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('devolve os itens normalmente quando o multiget responde 200', async () => {
    const client = new MercadoLivreApiClient();
    fetchSpy.mockResolvedValue(
      jsonResponse([
        {
          code: 200,
          body: { id: 'MLB1', title: 'Item 1', price: 10, status: 'active', available_quantity: 5, catalog_listing: true, catalog_product_id: 'MLB999' },
        },
      ]),
    );

    const result = await client.fetchCatalogListingSummaries(['MLB1'], 'token-valido');

    expect(result).toEqual([
      { id: 'MLB1', title: 'Item 1', price: 10, status: 'active', availableQuantity: 5, isCatalogListing: true, catalogProductId: 'MLB999', skuCode: null },
    ]);
  });

  it('401 no multiget: lança MercadoLivreAuthError (recuperável com refresh)', async () => {
    const client = new MercadoLivreApiClient();
    fetchSpy.mockResolvedValue(jsonResponse({ error: 'invalid_token', message: 'invalid access token' }, 401));

    await expect(client.fetchCatalogListingSummaries(['MLB1'], 'token-expirado')).rejects.toBeInstanceOf(MercadoLivreAuthError);
  });

  it('403 com blocked_by PolicyAgent: lança MercadoLivrePolicyBlockedError (sem retry)', async () => {
    const client = new MercadoLivreApiClient();
    fetchSpy.mockResolvedValue(
      jsonResponse({ error: 'forbidden', message: 'Result blocked by PolicyAgent', blocked_by: 'PA_UNAUTHORIZED_RESULT_FROM_POLICIES' }, 403),
    );

    await expect(client.fetchCatalogListingSummaries(['MLB1'], 'token-valido')).rejects.toBeInstanceOf(MercadoLivrePolicyBlockedError);
  });

  it('403 no formato real reportado do ML (code + blocked_by, sem error): lança MercadoLivrePolicyBlockedError', async () => {
    const client = new MercadoLivreApiClient();
    fetchSpy.mockResolvedValue(
      jsonResponse(
        { code: 'PA_UNAUTHORIZED_RESULT_FROM_POLICIES', blocked_by: 'PolicyAgent', message: 'At least one policy returned UNAUTHORIZED.' },
        403,
      ),
    );

    await expect(client.fetchCatalogListingSummaries(['MLB1'], 'token-valido')).rejects.toBeInstanceOf(MercadoLivrePolicyBlockedError);
  });

  it('403 sem sinal de PolicyAgent: lança Error genérico, não os tipos novos', async () => {
    const client = new MercadoLivreApiClient();
    fetchSpy.mockResolvedValue(jsonResponse({ error: 'access_denied', message: 'scope insuficiente' }, 403));

    await expect(client.fetchCatalogListingSummaries(['MLB1'], 'token-valido')).rejects.toThrow(/HTTP 403/);
    await expect(client.fetchCatalogListingSummaries(['MLB1'], 'token-valido')).rejects.not.toBeInstanceOf(MercadoLivrePolicyBlockedError);
  });

  it('500 no multiget: lança Error genérico (nenhum dos dois tipos novos)', async () => {
    const client = new MercadoLivreApiClient();
    fetchSpy.mockResolvedValue(jsonResponse({}, 500));

    await expect(client.fetchCatalogListingSummaries(['MLB1'], 'token-valido')).rejects.toThrow(/HTTP 500/);
    await expect(client.fetchCatalogListingSummaries(['MLB1'], 'token-valido')).rejects.not.toBeInstanceOf(MercadoLivreAuthError);
  });
});
