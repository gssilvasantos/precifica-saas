# ADR 0010 — Kyneti e Mazzei Pro Hub mantêm cadeias OAuth independentes do Mercado Livre

| | |
|---|---|
| **Status** | aceito |
| **Data** | 2026-12-14 |
| **Decisores** | Claude (agente), a pedido do Gui, com revisão de modelo superior (Opus, `software-architect`) antes da decisão |
| **Escopo** | cross-sistema (Kyneti ↔ Mazzei Pro Hub, repo externo `mazzei-pro-hub`); segue a investigação aberta pelo risco já registrado no ADR 0009 |

## Contexto

O ADR 0009 corrigiu uma corrida de renovação do `refresh_token` do Mercado Livre dentro do
próprio Kyneti, mas deixou em aberto um risco: as 4 criações de `access_token` quase
simultâneas observadas no painel do ML Developers poderiam ter outra causa além da corrida
interna do Kyneti — por exemplo, outro sistema do Gui usando o mesmo `client_id`.

Investigação em 14/12/2026:

1. **Mesmo `client_id` confirmado.** Só existe uma aplicação no DevCenter do Mercado Livre do
   Gui ("Kyneti SaaS App", `client_id` 2921311365270076) em produção, em revisão ou rejeitada.
   Qualquer sistema do Gui que conecte ao Mercado Livre usa necessariamente esse mesmo app.
2. **Mazzei Pro Hub tem conector ML próprio, com credencial e banco próprios.** Repo
   `mazzei-pro-hub`, `hub/src/connectors/mercadolivre/{oauth.ts,client.ts}` — porta direta do
   padrão pré-correção do Kyneti (mesmo `client_id`, tabela `Credential` separada, banco
   Postgres separado do Kyneti). Usado por ~30 rotas on-demand (tools do MCP) e por 1 cron
   horário do GitHub Actions (`.github/workflows/sync.yml`) — este último confirmado
   **sequencial internamente**, sem concorrência dentro de uma mesma execução.
3. **Existe (existia) um SEGUNDO deploy completo da API do Kyneti dentro do Render do Hub.**
   `supervisor.js` do `mazzei-pro-hub` roda 6 processos filhos num único Web Service
   combinado (`mazzei-pro-hub`, Render); um deles é uma cópia quase completa do código do
   Kyneti (`kyneti-api/`, porta interna 3006), com seu próprio potencial de renovar a MESMA
   conexão OAuth do Kyneti caso apontasse pro mesmo banco. Encontrado um kill switch
   `KYNETI_API_DISABLED` adicionado em 13/12/2026 (um dia antes deste incidente) — **confirmado
   ativo em produção em 14/12/2026** (`GET /kyneti-api/api/health` → 503 `"kyneti-api migrado
   para o VPS"`). Esse segundo processo não sobe hoje; não é causa do incidente original nem
   risco atual, mas era um candidato real até ser verificado.
4. **A matemática das "4 tokens quase simultâneos" não bate com uma corrida ENTRE Kyneti e o
   Hub.** Dois sistemas colidindo no mesmo `refresh_token` produzem no máximo 2 tokens
   conflitantes, não 4. Os candidatos reais para explicar 4 são (a) a própria corrida interna
   do Kyneti antes da correção do ADR 0009, e/ou (b) corrida interna dentro do Hub (várias das
   ~30 rotas on-demand disparadas em paralelo, sem nenhuma proteção de single-flight).

## Decisão

1. **Kyneti e Mazzei Pro Hub continuam com cadeias OAuth totalmente independentes** — cada um
   com sua própria tabela de credencial, seu próprio processo de renovação, sem nenhum
   endpoint ou mecanismo compartilhado entre os dois para ler/escrever o token um do outro.
2. **Hardening aplicado aos dois lados, cada um no seu próprio código**, em vez de um lock
   compartilhado entre sistemas:
   - Kyneti: já corrigido no ADR 0009 (single-flight por tenant, dentro do processo).
   - Hub: single-flight **module-level** (não de instância — `MercadoLivreConnector` é
     instanciado por requisição, um `Map` de instância não protegeria nada) adicionado em
     `hub/src/connectors/mercadolivre/client.ts`, 14/12/2026, mesmo padrão do Kyneti
     (releitura fresca da credencial dentro do lock, log estruturado sem nunca logar o valor
     do token).
3. **Não construir um endpoint de token compartilhado entre Kyneti e o Hub** — rejeitado
   explicitamente (ver Alternativas).

## Alternativas consideradas

| Alternativa | Por que não |
|---|---|
| Endpoint/serviço compartilhado: um dos dois sistemas vira a única fonte de verdade do token ML, o outro sempre lê dali | Alto custo de implementação e risco (acoplamento forte entre dois sistemas até então independentes, novo ponto único de falha) para resolver um problema sem evidência de que existe de verdade — os dois sistemas convivem há semanas sem falhas de `invalid_grant` que indicariam colisão real de cadeia de refresh |
| Lock distribuído (Redis/banco) entre os dois processos | Mesmo problema de custo/risco acima, e os dois sistemas nem compartilham infraestrutura de lock hoje (bancos Postgres diferentes) |
| Desligar o conector ML do Hub e centralizar tudo no Kyneti | Fora de escopo — o Hub tem ~30 rotas e um cron dependendo do conector hoje; migração maior, não uma correção de corrida |

## Consequências

**Positivas**
- Cada sistema protege sua própria cadeia de renovação sem precisar confiar no estado interno
  do outro — mais simples de raciocinar e de testar isoladamente.
- Fecha a lacuna real encontrada (Hub sem nenhuma proteção) sem introduzir acoplamento novo.

**Negativas / custo aceito**
- Se um dia os dois sistemas precisarem *de fato* compartilhar a mesma conexão ML (hoje não
  compartilham — cada um tem sua própria tabela de credencial), este ADR não resolve isso;
  seria uma decisão nova, não uma extensão desta.
- O Hub ainda tem os mesmos conectores (Olist, Magalu, Shopee, Shopee-ads) com o padrão
  pré-correção, sem proteção — fora do escopo desta correção pontual (ver Pendências).

## Riscos

| Risco | Sinal de alerta | Plano se acontecer |
|---|---|---|
| Suspeita de que os dois sistemas acabam colidindo de outro jeito não identificado aqui | `invalid_grant` ou reconexões manuais recorrentes em qualquer um dos dois | Correlacionar timestamp exato do painel do ML com `AuditLog` do Hub e logs do Kyneti antes de qualquer mudança estrutural |
| Outros conectores do Hub (Olist, Magalu, Shopee, Shopee-ads) têm a mesma corrida sem proteção | Comportamento equivalente (token duplicado/reconexão forçada) nesses outros serviços | Aplicar o mesmo padrão module-level single-flight, um de cada vez, com o mesmo cuidado de teste |

## Reversibilidade

Alta: nenhuma mudança de schema ou de contrato entre sistemas. Reverter o hardening do Hub é
voltar à versão anterior de `client.ts` (sem o `Map` module-level).

## Referências

- ADR 0009 (`0009-refresh-oauth-single-flight-em-processo.md`) — correção original no Kyneti e
  o risco que abriu esta investigação.
- Consulta a modelo superior (`software-architect`, Opus, 14/12/2026) — veredito completo sobre
  a matemática das 4 colisões e a recomendação de não construir endpoint compartilhado.
- `mazzei-pro-hub` (repo), `hub/src/connectors/mercadolivre/{oauth.ts,client.ts}`,
  `.github/workflows/sync.yml`, `supervisor.js` (flag `KYNETI_API_DISABLED`).
- Painel Mercado Livre Developers → Minhas aplicações (confirmação de app único).
- `GET https://mazzei-pro-hub.onrender.com/kyneti-api/api/health` (14/12/2026) → 503,
  confirmando o segundo deploy do Kyneti no Render desligado.
