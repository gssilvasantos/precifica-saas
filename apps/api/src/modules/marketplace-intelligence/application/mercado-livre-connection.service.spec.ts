import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MercadoLivreConnectionService } from './mercado-livre-connection.service';
import { MercadoLivreConnectionRepository, MercadoLivreConnectionRecord } from './ports/mercado-livre-connection-repository.port';
import { CredentialEncryptionService } from '../../../shared/security/credential-encryption.service';
import { MercadoLivreApiClient, MlOAuthTokenResponse } from '../infrastructure/providers/mercado-livre/mercado-livre-api.client';

// CredentialEncryptionService.onModuleInit agora falha alto sem a env var
// (20/10/2026, correção de segurança — nunca mais um fallback de chave de
// dev silencioso). Mesmo padrão já usado em olist-v3-connection.service.spec.ts.
process.env.ERP_CREDENTIALS_ENCRYPTION_KEY = 'chave-de-teste-nao-usar-em-producao';

function buildRecord(overrides: Partial<MercadoLivreConnectionRecord> = {}): MercadoLivreConnectionRecord {
  return {
    tenantId: 'tenant-1',
    sellerId: '999',
    accessTokenEnc: 'enc(access-old)',
    refreshTokenEnc: 'enc(refresh-old)',
    tokenType: 'bearer',
    scope: 'offline_access read',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000), // 1h no futuro — bem dentro da margem de segurança
    isActive: true,
    lastRefreshedAt: null,
    ...overrides,
  };
}

function buildTokenResponse(overrides: Partial<MlOAuthTokenResponse> = {}): MlOAuthTokenResponse {
  return {
    access_token: 'new-access-token',
    token_type: 'bearer',
    expires_in: 21600,
    scope: 'offline_access read',
    user_id: 999,
    refresh_token: 'new-refresh-token',
    ...overrides,
  };
}

describe('MercadoLivreConnectionService', () => {
  const OLD_ENV = process.env;

  beforeEach(() => {
    process.env = {
      ...OLD_ENV,
      MERCADO_LIVRE_CLIENT_ID: 'client-id-123',
      MERCADO_LIVRE_CLIENT_SECRET: 'client-secret-456',
      MERCADO_LIVRE_REDIRECT_URI: 'https://app.kyneti.dev/integrations/mercado-livre/callback',
    };
  });

  afterEach(() => {
    process.env = OLD_ENV;
  });

  function buildService(record: MercadoLivreConnectionRecord | null = null) {
    const connections: jest.Mocked<MercadoLivreConnectionRepository> = {
      findByTenant: jest.fn().mockResolvedValue(record),
      findAllActive: jest.fn().mockResolvedValue(record ? [record] : []),
      upsert: jest.fn().mockImplementation((tenantId, data) =>
        Promise.resolve({ tenantId, isActive: true, lastRefreshedAt: new Date(), ...data }),
      ),
      deactivate: jest.fn().mockResolvedValue(undefined),
    };
    // CredentialEncryptionService real (não mockado) — testa a ida-e-volta
    // de verdade (encrypt/decrypt), inclusive para o state do OAuth2.
    const credentials = new CredentialEncryptionService();
    credentials.onModuleInit();
    const client: jest.Mocked<MercadoLivreApiClient> = {
      exchangeCodeForToken: jest.fn(),
      refreshAccessToken: jest.fn(),
      fetchOrders: jest.fn(),
      fetchTopLevelCategories: jest.fn(),
      fetchListingPrices: jest.fn(),
    } as unknown as jest.Mocked<MercadoLivreApiClient>;

    const alerts = { emitAlert: jest.fn() };

    const service = new MercadoLivreConnectionService(connections, credentials, client, alerts);
    return { service, connections, credentials, client, alerts };
  }

  describe('buildAuthorizationUrl', () => {
    it('monta a URL de autorização com client_id/redirect_uri/state', () => {
      const { service } = buildService();

      const url = service.buildAuthorizationUrl('tenant-1');

      expect(url).toContain('https://auth.mercadolivre.com.br/authorization?');
      expect(url).toContain('client_id=client-id-123');
      expect(url).toContain('response_type=code');
      expect(url).toMatch(/state=/);
    });

    it('o state nunca expõe o tenantId em texto puro na URL', () => {
      const { service } = buildService();

      const url = service.buildAuthorizationUrl('tenant-super-secreto');

      expect(url).not.toContain('tenant-super-secreto');
    });
  });

  describe('handleCallback', () => {
    it('decodifica o state, troca o code por tokens e persiste criptografado', async () => {
      const { service, connections, client } = buildService();
      client.exchangeCodeForToken.mockResolvedValue(buildTokenResponse());
      const state = service.buildAuthorizationUrl('tenant-1').match(/state=([^&]+)/)![1];
      const decodedState = decodeURIComponent(state);

      await service.handleCallback('auth-code-xyz', decodedState);

      expect(client.exchangeCodeForToken).toHaveBeenCalledWith(
        'client-id-123',
        'client-secret-456',
        'auth-code-xyz',
        'https://app.kyneti.dev/integrations/mercado-livre/callback',
      );
      expect(connections.upsert).toHaveBeenCalledWith(
        'tenant-1',
        expect.objectContaining({ sellerId: '999' }),
      );
      // Nunca persiste o token em texto puro.
      const [, upsertData] = connections.upsert.mock.calls[0];
      expect(upsertData.accessTokenEnc).not.toContain('new-access-token');
      expect(upsertData.refreshTokenEnc).not.toContain('new-refresh-token');
    });

    it('state adulterado (payload inválido): lança BadRequestException, nunca chama o client', async () => {
      const { service, client } = buildService();

      await expect(service.handleCallback('code', 'lixo-nao-criptografado')).rejects.toThrow(BadRequestException);
      expect(client.exchangeCodeForToken).not.toHaveBeenCalled();
    });

    it('state expirado (issuedAt antigo): lança BadRequestException', async () => {
      const { service, credentials, client } = buildService();
      const staleState = credentials.encrypt(JSON.stringify({ tenantId: 'tenant-1', issuedAt: Date.now() - 20 * 60 * 1000 }));

      await expect(service.handleCallback('code', staleState)).rejects.toThrow(BadRequestException);
      expect(client.exchangeCodeForToken).not.toHaveBeenCalled();
    });
  });

  describe('getValidAccessToken', () => {
    it('sem tenantId: lança BadRequestException (authScope TENANT exige tenant)', async () => {
      const { service } = buildService();
      await expect(service.getValidAccessToken(undefined)).rejects.toThrow(BadRequestException);
    });

    it('sem conexão ativa: lança NotFoundException', async () => {
      const { service } = buildService(null);
      await expect(service.getValidAccessToken('tenant-1')).rejects.toThrow(NotFoundException);
    });

    it('token ainda válido (bem dentro da margem de segurança): devolve o token decifrado, NUNCA renova', async () => {
      // buildService cria sua própria CredentialEncryptionService (chave dev
      // determinística, mesmo processo) — usamos o helper devolvido para
      // gerar o ciphertext do fixture, garantindo que a mesma chave decifra.
      const { service, connections, client, credentials } = buildService(null);
      const record = buildRecord({ accessTokenEnc: credentials.encrypt('access-valido') });
      connections.findByTenant.mockResolvedValue(record);

      const token = await service.getValidAccessToken('tenant-1');

      expect(token).toBe('access-valido');
      expect(client.refreshAccessToken).not.toHaveBeenCalled();
    });

    it('token vencido: renova automaticamente via refreshAccessToken e persiste o novo par', async () => {
      const { service, connections, client, credentials } = buildService(null);
      const record = buildRecord({
        refreshTokenEnc: credentials.encrypt('refresh-valido'),
        expiresAt: new Date(Date.now() - 1000), // já vencido
      });
      connections.findByTenant.mockResolvedValue(record);
      client.refreshAccessToken.mockResolvedValue(buildTokenResponse({ access_token: 'renovado-123' }));

      const token = await service.getValidAccessToken('tenant-1');

      expect(client.refreshAccessToken).toHaveBeenCalledWith('client-id-123', 'client-secret-456', 'refresh-valido');
      expect(token).toBe('renovado-123');
      expect(connections.upsert).toHaveBeenCalledWith('tenant-1', expect.objectContaining({ sellerId: '999' }));
    });

    it('token perto de expirar (dentro da margem de segurança): renova ANTES de vencer de verdade', async () => {
      const { service, connections, client, credentials } = buildService(null);
      const record = buildRecord({
        refreshTokenEnc: credentials.encrypt('refresh-valido'),
        expiresAt: new Date(Date.now() + 60 * 1000), // 1 min no futuro — dentro da margem de 5 min
      });
      connections.findByTenant.mockResolvedValue(record);
      client.refreshAccessToken.mockResolvedValue(buildTokenResponse());

      await service.getValidAccessToken('tenant-1');

      expect(client.refreshAccessToken).toHaveBeenCalled();
    });

    it('Observabilidade: falha no refreshAccessToken emite alerta técnico ERROR e relança o erro original', async () => {
      const { service, connections, client, credentials, alerts } = buildService(null);
      const record = buildRecord({
        refreshTokenEnc: credentials.encrypt('refresh-valido'),
        expiresAt: new Date(Date.now() - 1000), // já vencido
      });
      connections.findByTenant.mockResolvedValue(record);
      client.refreshAccessToken.mockRejectedValue(new Error('refresh_token revogado pelo Mercado Livre'));

      await expect(service.getValidAccessToken('tenant-1')).rejects.toThrow('refresh_token revogado pelo Mercado Livre');

      expect(alerts.emitAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'MercadoLivreConnectionService',
          severity: 'ERROR',
          context: expect.objectContaining({ tenantId: 'tenant-1' }),
        }),
      );
    });
  });

  // Incidente 14/12/2026 — fetchCatalogListingSummaries pode receber 401 do
  // ML mesmo com um token que getValidAccessToken considera "válido" (ver
  // comentário de REFRESH_SAFETY_MARGIN_MS). forceRefreshAccessToken é a
  // única rota que IGNORA essa margem e renova de verdade.
  describe('forceRefreshAccessToken', () => {
    it('sem conexão ativa: lança NotFoundException', async () => {
      const { service } = buildService(null);
      await expect(service.forceRefreshAccessToken('tenant-1', 'token-rejeitado')).rejects.toThrow(NotFoundException);
    });

    it('token gravado ainda é o rejeitado: renova mesmo bem dentro da margem de segurança (ignora expiresAt)', async () => {
      const { service, connections, client, credentials } = buildService(null);
      const record = buildRecord({
        accessTokenEnc: credentials.encrypt('token-rejeitado'),
        refreshTokenEnc: credentials.encrypt('refresh-valido'),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000), // 1h no futuro — bem dentro da margem
      });
      connections.findByTenant.mockResolvedValue(record);
      client.refreshAccessToken.mockResolvedValue(buildTokenResponse({ access_token: 'forcado-123' }));

      const token = await service.forceRefreshAccessToken('tenant-1', 'token-rejeitado');

      expect(client.refreshAccessToken).toHaveBeenCalledWith('client-id-123', 'client-secret-456', 'refresh-valido');
      expect(token).toBe('forcado-123');
      expect(connections.upsert).toHaveBeenCalledWith('tenant-1', expect.objectContaining({ sellerId: '999' }));
    });

    // Revisão 14/12/2026 (modelo superior) — o cenário real do incidente:
    // duas chamadas concorrentes levam 401 com o MESMO access_token antigo.
    // Uma já renovou por fora (outra chamada, ou getValidAccessToken) antes
    // desta rodar: o token gravado agora é DIFERENTE do rejeitado, então não
    // deve bater no ML de novo — só devolve o que já está gravado.
    it('token gravado já mudou (outra chamada já renovou): NÃO chama o ML de novo, devolve o gravado', async () => {
      const { service, connections, client, credentials } = buildService(null);
      const record = buildRecord({
        accessTokenEnc: credentials.encrypt('token-ja-renovado-por-outra-chamada'),
        refreshTokenEnc: credentials.encrypt('refresh-valido'),
      });
      connections.findByTenant.mockResolvedValue(record);

      const token = await service.forceRefreshAccessToken('tenant-1', 'token-antigo-rejeitado');

      expect(client.refreshAccessToken).not.toHaveBeenCalled();
      expect(connections.upsert).not.toHaveBeenCalled();
      expect(token).toBe('token-ja-renovado-por-outra-chamada');
    });

    it('falha no refresh: emite o mesmo alerta técnico ERROR e relança o erro original', async () => {
      const { service, connections, client, credentials, alerts } = buildService(null);
      const record = buildRecord({
        accessTokenEnc: credentials.encrypt('token-rejeitado'),
        refreshTokenEnc: credentials.encrypt('refresh-valido'),
      });
      connections.findByTenant.mockResolvedValue(record);
      client.refreshAccessToken.mockRejectedValue(new Error('refresh_token revogado pelo Mercado Livre'));

      await expect(service.forceRefreshAccessToken('tenant-1', 'token-rejeitado')).rejects.toThrow(
        'refresh_token revogado pelo Mercado Livre',
      );

      expect(alerts.emitAlert).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'MercadoLivreConnectionService', severity: 'ERROR', context: expect.objectContaining({ tenantId: 'tenant-1' }) }),
      );
    });
  });

  // Incidente 14/12/2026 — evidência real em produção: 4 access tokens do
  // mesmo tenant criados em menos de 1s de diferença (visto no painel
  // "Administrar permissões" do Mercado Livre Developers), sintoma clássico
  // de chamadas concorrentes de renovação disparando refreshes em paralelo
  // contra um refresh_token de uso único. Estes testes forçam a sobreposição
  // de verdade com promises controladas manualmente (nunca setTimeout/relógio
  // real), do mesmo jeito que olist-v3-connection.service.spec.ts já faz.
  describe('renovação concorrente (single-flight por tenant)', () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    it('N chamadas concorrentes de getValidAccessToken (token vencido): só 1 refresh, todas recebem o mesmo token', async () => {
      const { service, connections, client, credentials } = buildService(null);
      const record = buildRecord({
        refreshTokenEnc: credentials.encrypt('refresh-valido'),
        expiresAt: new Date(Date.now() - 1000), // já vencido
      });
      connections.findByTenant.mockResolvedValue(record);
      const gate = deferred<void>();
      client.refreshAccessToken.mockImplementation(async () => {
        await gate.promise; // segura o refresh "em voo" até as 3 chamadas já terem entrado
        return buildTokenResponse({ access_token: 'renovado-unico' });
      });

      const calls = [
        service.getValidAccessToken('tenant-1'),
        service.getValidAccessToken('tenant-1'),
        service.getValidAccessToken('tenant-1'),
      ];
      // Dá a chance de as 3 chamadas rodarem até ficarem bloqueadas no gate.
      await Promise.resolve();
      await Promise.resolve();
      gate.resolve();
      const tokens = await Promise.all(calls);

      expect(client.refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(connections.upsert).toHaveBeenCalledTimes(1);
      expect(tokens).toEqual(['renovado-unico', 'renovado-unico', 'renovado-unico']);
    });

    it('mistura concorrente de getValidAccessToken e forceRefreshAccessToken para o mesmo tenant: 1 refresh só', async () => {
      const { service, connections, client, credentials } = buildService(null);
      const record = buildRecord({
        accessTokenEnc: credentials.encrypt('token-atual'),
        refreshTokenEnc: credentials.encrypt('refresh-valido'),
        expiresAt: new Date(Date.now() - 1000), // já vencido — getValidAccessToken também precisa renovar
      });
      connections.findByTenant.mockResolvedValue(record);
      const gate = deferred<void>();
      client.refreshAccessToken.mockImplementation(async () => {
        await gate.promise;
        return buildTokenResponse({ access_token: 'renovado-misto' });
      });

      const calls = [
        service.getValidAccessToken('tenant-1'),
        service.forceRefreshAccessToken('tenant-1', 'token-atual'),
      ];
      await Promise.resolve();
      await Promise.resolve();
      gate.resolve();
      const tokens = await Promise.all(calls);

      expect(client.refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(tokens).toEqual(['renovado-misto', 'renovado-misto']);
    });

    it('N chamadas concorrentes de forceRefreshAccessToken com o mesmo token rejeitado: 1 refresh só', async () => {
      const { service, connections, client, credentials } = buildService(null);
      const record = buildRecord({
        accessTokenEnc: credentials.encrypt('token-rejeitado'),
        refreshTokenEnc: credentials.encrypt('refresh-valido'),
      });
      connections.findByTenant.mockResolvedValue(record);
      const gate = deferred<void>();
      client.refreshAccessToken.mockImplementation(async () => {
        await gate.promise;
        return buildTokenResponse({ access_token: 'forcado-unico' });
      });

      const calls = [
        service.forceRefreshAccessToken('tenant-1', 'token-rejeitado'),
        service.forceRefreshAccessToken('tenant-1', 'token-rejeitado'),
        service.forceRefreshAccessToken('tenant-1', 'token-rejeitado'),
      ];
      await Promise.resolve();
      await Promise.resolve();
      gate.resolve();
      const tokens = await Promise.all(calls);

      expect(client.refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(tokens).toEqual(['forcado-unico', 'forcado-unico', 'forcado-unico']);
    });

    it('releitura usa o refresh_token MAIS RECENTE do repositório, nunca o que o 1º chamador capturou', async () => {
      const { service, connections, client, credentials } = buildService(null);
      // Simula: entre a primeira leitura (fora do single-flight) e a releitura
      // dentro dele, outra fonte já trocou o refresh_token gravado.
      connections.findByTenant.mockResolvedValueOnce(
        buildRecord({ refreshTokenEnc: credentials.encrypt('refresh-token-velho'), expiresAt: new Date(Date.now() - 1000) }),
      );
      connections.findByTenant.mockResolvedValue(
        buildRecord({ refreshTokenEnc: credentials.encrypt('refresh-token-novo'), expiresAt: new Date(Date.now() - 1000) }),
      );
      client.refreshAccessToken.mockResolvedValue(buildTokenResponse({ access_token: 'renovado-com-token-novo' }));

      const token = await service.getValidAccessToken('tenant-1');

      expect(client.refreshAccessToken).toHaveBeenCalledWith('client-id-123', 'client-secret-456', 'refresh-token-novo');
      expect(token).toBe('renovado-com-token-novo');
    });

    it('isolamento entre tenants: 2 refreshes independentes, falha de um não afeta o outro', async () => {
      const { service, connections, client, credentials } = buildService(null);
      connections.findByTenant.mockImplementation(async (tenantId: string) =>
        buildRecord({
          tenantId,
          refreshTokenEnc: credentials.encrypt(`refresh-${tenantId}`),
          expiresAt: new Date(Date.now() - 1000),
        }),
      );
      client.refreshAccessToken.mockImplementation(async (_id, _secret, refreshToken) => {
        if (refreshToken === 'refresh-tenant-com-erro') throw new Error('refresh_token revogado');
        return buildTokenResponse({ access_token: `ok-${refreshToken}` });
      });

      const [resultadoA, resultadoB] = await Promise.allSettled([
        service.getValidAccessToken('tenant-ok'),
        service.getValidAccessToken('tenant-com-erro'),
      ]);

      expect(resultadoA).toMatchObject({ status: 'fulfilled', value: 'ok-refresh-tenant-ok' });
      expect(resultadoB.status).toBe('rejected');
      expect(client.refreshAccessToken).toHaveBeenCalledTimes(2);
    });

    it('refresh falha: todos os que aguardavam recebem o erro, 1 alerta só, e uma chamada POSTERIOR tenta de novo', async () => {
      const { service, connections, client, credentials, alerts } = buildService(null);
      const record = buildRecord({
        refreshTokenEnc: credentials.encrypt('refresh-valido'),
        expiresAt: new Date(Date.now() - 1000),
      });
      connections.findByTenant.mockResolvedValue(record);
      client.refreshAccessToken.mockRejectedValueOnce(new Error('falha transitória'));

      const resultados = await Promise.allSettled([
        service.getValidAccessToken('tenant-1'),
        service.getValidAccessToken('tenant-1'),
      ]);

      expect(resultados.every((r) => r.status === 'rejected')).toBe(true);
      expect(client.refreshAccessToken).toHaveBeenCalledTimes(1);
      expect(alerts.emitAlert).toHaveBeenCalledTimes(1);

      // O Map foi limpo (finally) — uma chamada depois da falha tenta de novo.
      client.refreshAccessToken.mockResolvedValueOnce(buildTokenResponse({ access_token: 'recuperou-depois' }));
      const token = await service.getValidAccessToken('tenant-1');
      expect(token).toBe('recuperou-depois');
      expect(client.refreshAccessToken).toHaveBeenCalledTimes(2);
    });
  });

  describe('disconnect / getStatus / listActiveTenantIds', () => {
    it('disconnect sem conexão existente: lança NotFoundException', async () => {
      const { service } = buildService(null);
      await expect(service.disconnect('tenant-1')).rejects.toThrow(NotFoundException);
    });

    it('disconnect desativa a conexão existente', async () => {
      const { service, connections } = buildService(buildRecord());
      await service.disconnect('tenant-1');
      expect(connections.deactivate).toHaveBeenCalledWith('tenant-1');
    });

    it('getStatus sem conexão: connected false', async () => {
      const { service } = buildService(null);
      await expect(service.getStatus('tenant-1')).resolves.toMatchObject({ connected: false, isActive: false });
    });

    it('getStatus com conexão ativa: expõe sellerId/expiresAt, nunca os tokens', async () => {
      const { service } = buildService(buildRecord());
      const status = await service.getStatus('tenant-1');
      expect(status).toMatchObject({ connected: true, isActive: true, sellerId: '999' });
      expect(JSON.stringify(status)).not.toContain('accessTokenEnc');
    });

    it('listActiveTenantIds devolve os tenants com conexão ativa', async () => {
      const { service } = buildService(buildRecord());
      await expect(service.listActiveTenantIds()).resolves.toEqual(['tenant-1']);
    });
  });
});
