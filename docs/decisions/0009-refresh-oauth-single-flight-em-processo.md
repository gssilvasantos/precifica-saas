# ADR 0009 — Renovação de token OAuth single-flight por tenant, só dentro do processo

| | |
|---|---|
| **Status** | aceito |
| **Data** | 2026-12-14 |
| **Decisores** | Claude (agente), a pedido do Gui, com revisão de modelo superior (Opus) antes da implementação |
| **Escopo** | módulo (marketplace-intelligence); mesmo padrão já existente em erp-integration |

## Contexto

Incidente 14/12/2026: no painel "Administrar permissões" do Mercado Livre Developers, o
tenant real (Rita Mazzei Beauty) mostrou 4 access tokens diferentes criados em menos de 1s de
diferença entre si — sintoma de múltiplas chamadas concorrentes de renovação disparadas ao
mesmo tempo para o mesmo tenant. O `refresh_token` do Mercado Livre (e do Olist) é de uso
único: duas renovações concorrentes usando o mesmo `refresh_token` podem gravar no banco um
`access_token` que o próprio provedor já considera superado, quebrando a conexão até alguém
reconectar via OAuth.

Esse padrão já existia, identificado e resolvido, em `OlistV3ConnectionService`
(`erp-integration/application/olist-v3-connection.service.ts`), com um `Map<tenantId,
Promise<string>>` de renovações em voo. `MercadoLivreConnectionService` ainda não tinha essa
proteção quando `forceRefreshAccessToken` foi criado (mesmo dia, correção anterior do 401 no
multiget de catálogo).

## Decisão

1. **Single-flight por tenant**, mesmo padrão do Olist v3: um `Map` de instância
   (`refreshing`) guarda a promise de renovação em andamento por `tenantId`. Chamadas
   concorrentes para o mesmo tenant aguardam a MESMA promise em vez de cada uma chamar o
   Mercado Livre.
2. **Releitura dentro do single-flight**: o vencedor (quem efetivamente entra no `Map`) relê
   o registro do banco (`findByTenant`) e decide, com dado fresco, se vale a pena renovar:
   - `getValidAccessToken`: renova só se o token relido ainda está dentro da margem de
     segurança (pode já ter sido renovado por outra chamada entre a 1ª leitura e a entrada no
     single-flight).
   - `forceRefreshAccessToken(tenantId, rejectedAccessToken)`: muda de assinatura — agora
     recebe o token que causou o 401, não só o tenantId. Só chama o Mercado Livre se o
     `accessToken` gravado AGORA ainda for exatamente o que foi rejeitado; se já é outro
     (outra chamada concorrente já renovou), devolve o gravado sem bater no ML de novo.
3. **`postOAuthToken` (client) não retenta mais em timeout** — só em 429. Um timeout no
   `/oauth/token` pode significar que o Mercado Livre já processou a troca/renovação do outro
   lado da conexão antes da resposta chegar; retentar com o mesmo `code`/`refresh_token`
   (ambos de uso único) na suposição de falha gera `invalid_grant` ou um 2º token
   concorrente — exatamente o problema que este ADR corrige.
4. **Alerta técnico fica dentro do single-flight**: 1 alerta por falha real de renovação, não
   1 por chamador que só estava esperando a mesma promise.

## Alternativas consideradas

| Alternativa | Por que não (sozinha) |
|---|---|
| Só janela de tempo (`lastRefreshedAt` recente → não renova) | Janela arbitrária, ainda sobra corrida entre ler e chamar o ML |
| Só single-flight, sem releitura por valor de token | `forceRefreshAccessToken` é reativo (chamado depois de um 401 já observado) — duas chamadas que levaram 401 quase ao mesmo tempo, mas uma processa um pouco depois da outra, podem cair fora da janela do `Map` (uma já terminou e saiu do `Map` quando a outra entra) e cada uma dispara seu próprio refresh |
| Lock distribuído (banco ou Redis) agora | Resolve concorrência ENTRE processos/réplicas, que não é o problema observado hoje (container único); dependência nova sem necessidade concreta comprovada |

## Consequências

**Positivas**
- Elimina, dentro de um mesmo processo, o cenário observado nos logs de produção (N
  refreshes quase simultâneos para o mesmo tenant).
- `forceRefreshAccessToken` por comparação de token converge corretamente mesmo quando as
  chamadas concorrentes não se sobrepõem exatamente no tempo (uma começa pouco depois da
  outra terminar).

**Negativas / custo aceito**
- `forceRefreshAccessToken` muda de assinatura (quebra de contrato interno) — único chamador
  hoje é `MlCatalogCampaignService.fetchCatalogSummariesResilient`, já atualizado.
- Um `findByTenant` a mais por renovação (barato, raro — só no caminho de renovar).
- Falha do vencedor é herdada por todos que estavam aguardando a mesma promise: N chamadas
  concorrentes falham juntas com o mesmo erro, em vez de cada uma falhar isoladamente. Aceito
  porque, sem o single-flight, elas falhariam de qualquer forma (com `invalid_grant` por causa
  da própria corrida).

## Limitação conhecida: só funciona dentro de UM processo

O `Map` é um campo de instância do service (singleton do Nest) — vive na memória de UM
processo Node. Hoje a API roda como container único no VPS (Hostinger), então isso cobre o
cenário real. **Se a API escalar para múltiplas réplicas**, esta proteção deixa de valer entre
processos diferentes: duas réplicas podem, cada uma, achar que são a única renovando o mesmo
tenant e colidir exatamente como antes.

A releitura antes de renovar (item 2 da decisão) estreita a janela de corrida mesmo entre
processos diferentes — mas não a fecha, porque ainda existe uma janela entre "ler" e "chamar o
Mercado Livre" em cada processo.

Mesmo risco, mesma limitação, já existe em `OlistV3ConnectionService` — não é novo deste ADR,
só agora documentado.

**Caminho futuro, se/quando escalar** (não implementado agora — não há necessidade concreta
hoje):
- Lease otimista no banco: coluna `refreshLeaseUntil` na tabela de conexão + `UPDATE ...
  WHERE refreshLeaseUntil < now()` condicional (quem conseguir o `UPDATE` é quem renova),
  sem nenhuma chamada HTTP dentro da transação do lease.
- `pg_advisory_lock` de sessão **não é opção seguro aqui**: a conexão de produção passa pelo
  pooler do Supabase em modo transação (porta 6543), que não garante a mesma sessão de
  conexão entre o `LOCK` e o restante do código — o lock poderia ser liberado antes da hora.
- O mesmo risco de corrida entre processos também existe, à parte, na sobreposição de dois
  containers durante um deploy (o antigo ainda de pé enquanto o novo já sobe) — vale lembrar
  disso ao desenhar a solução futura, não é exclusivo de múltiplas réplicas "de regime".

## Riscos

| Risco | Sinal de alerta | Plano se acontecer |
|---|---|---|
| Diagnóstico original (4 tokens quase simultâneos) tinha outra causa (ex.: outro sistema do Gui usando o mesmo `client_id` do Mercado Livre) | Painel "Administrar permissões" do ML volta a mostrar tokens quase simultâneos mesmo depois deste deploy | Confirmar se Mazzei Pro Hub/Mazzei Pro Seller usam o mesmo `client_id` do Kyneti; se sim, a correção precisa se estender a esse outro sistema também — **investigado em 14/12/2026, ver ADR 0010**: mesmo `client_id` confirmado (só existe 1 app no DevCenter do Gui), mas as evidências de 4 tokens não se explicam por corrida ENTRE Kyneti e o Hub (máximo 2 colidiriam); single-flight aplicado também ao conector do Hub (`hub/src/connectors/mercadolivre/client.ts`, repo `mazzei-pro-hub`) como hardening, mas os dois sistemas seguem com cadeias OAuth independentes, por decisão |
| API escalar para múltiplas réplicas sem revisitar este ADR | Voltam a aparecer tokens quase simultâneos, agora com o Map "não vendo" as renovações da outra réplica | Implementar o lease otimista descrito acima antes de escalar horizontalmente |
| `invalid_grant` real (não causado pela corrida) gera alerta a cada nova tentativa | Volume de alertas ERROR de `MercadoLivreConnectionService` para o mesmo tenant | Tarefa separada: classificar `invalid_grant` como `MERCADO_LIVRE_RECONNECT_REQUIRED` com corte de alertas repetidos por tempo — não implementado nesta correção, de propósito, porque um `invalid_grant` logo após o deploy pode ainda ser efeito colateral da corrida antiga |

## Reversibilidade

Alta: o `Map` e a releitura são aditivos, sem mudança de schema. Reverter é só voltar à versão
anterior do service (chamando `client.refreshAccessToken` direto, sem single-flight nem
releitura por token).

## Referências

- Painel de evidência: Mercado Livre Developers → Minhas aplicações → Kyneti SaaS App →
  Administrar permissões → Ver tokens (RMBEAUTY, 14/12/2026 ~08:25).
- Revisão prévia (Opus, `software-architect`) que aprovou esta abordagem antes da
  implementação, com os 4 ajustes obrigatórios refletidos nesta decisão.
- Padrão de referência: `apps/api/src/modules/erp-integration/application/olist-v3-connection.service.ts`
  (linhas 46-49, 97-126) e seu spec (`olist-v3-connection.service.spec.ts`).
- `apps/api/src/modules/marketplace-intelligence/application/mercado-livre-connection.service.ts`
  e `mercado-livre-connection.service.spec.ts`.
- `apps/api/src/modules/marketplace-intelligence/infrastructure/providers/mercado-livre/mercado-livre-api.client.ts`
  (`postOAuthToken`, linhas ~766-783).
- `apps/api/src/modules/promotion-intelligence/application/ml-catalog-campaign.service.ts`
  (`fetchCatalogSummariesResilient`).
