# ADR 0011 — Migração da API de Render+Supabase para VPS único (Hostinger)

| | |
|---|---|
| **Status** | aceito (migração já concluída em produção no momento em que este ADR foi escrito) |
| **Data** | 2026-12-14 (ADR escrito retroativamente - a migração em si começou antes, ver "Honestidade" abaixo) |
| **Decisores** | Gui; Claude (agente) documentando a decisão já tomada |
| **Escopo** | infraestrutura de produção — compute e banco da API Kyneti |

## Honestidade

Este ADR foi escrito **depois** da migração já estar em andamento/concluída (confirmado em
14/12/2026: `kyneti-api` e `kyneti-postgres` já rodando como containers Docker na VPS, com
Caddy nativo fazendo reverse proxy e TLS). O racional completo de "por que migrar" não foi
capturado no momento da decisão original — o que segue é a reconstrução do que dá pra confirmar
por inspeção direta, mais o que apareceu como motivação explícita no código (`supervisor.js` do
Mazzei Pro Hub, comentário do kill switch `KYNETI_API_DISABLED`, 13/12/2026: "migracao do
backend Kyneti pro VPS"). Se houver motivação adicional que só o Gui conhece, **não assumida
aqui** - este documento regista o que está comprovado, não inventa o resto.

## Contexto

A topologia original (`docs/deploy-render-supabase-r2.md`, passos 1-4 concluídos) rodava a API
num Render Web Service com Postgres gerenciado pelo Supabase (pooled 6543 / direct 5432) e
storage no Cloudflare R2. Essa topologia está **substituída** para o que está em produção hoje:
API e Postgres rodam como containers Docker num VPS único da Hostinger
(`srv2270882.hstgr.cloud`), com Caddy nativo (não containerizado) fazendo TLS e reverse proxy
pros domínios `api.kyneti.com.br` e `vps-test-api.kyneti.com.br`.

Evidência de que a migração foi deliberada e coordenada com cuidado, não um acidente: o
`supervisor.js` do Mazzei Pro Hub (repo externo, mesmo Gui) ganhou um kill switch
`KYNETI_API_DISABLED` em 13/12/2026 especificamente para desligar, sem derrubar o resto do Hub,
uma segunda cópia da API do Kyneti que rodava embutida no Render do Hub — "preparado... migracao
do backend Kyneti pro VPS... Usado pra congelar o processo Kyneti no Render (parar
escrita/renovação de token OAuth) SEM derrubar hub/backend/conectores... ver revisão de
segurança que pediu isso em vez de suspender o serviço inteiro." Essa flag foi confirmada ativa
em produção em 14/12/2026.

Resquício visível da migração do próprio banco: `/opt/kyneti/postgres-data-pg16-old-...` (dado
de uma versão anterior do Postgres, provavelmente mantido como rede de segurança durante a
transição) e `/root/secrets/prod_supabase_url.txt` (aponta, pelo nome, pra connection string do
Supabase antigo — mantido, não removido).

## Decisão

Produção passa a rodar em:

- **Compute:** container Docker `kyneti-api` na VPS, atrás de Caddy (TLS automático via
  Let's Encrypt, padrão do Caddy) fazendo reverse proxy.
- **Banco:** container Docker `kyneti-postgres` (imagem `postgres:18`) na mesma VPS, dado real
  em bind mount (`/opt/kyneti/postgres-data`), não em volume anônimo.
- **Storage de arquivo:** mantido no Cloudflare R2 (`STORAGE_DRIVER=r2`) — não migrado, único
  pedaço da topologia original que permanece.
- **Segredos:** arquivo único `/opt/kyneti/api.env` + arquivos avulsos em `/root/secrets/`,
  substituindo as variáveis de ambiente do painel do Render.

Ver `docs/deploy-vps.md` para a topologia completa e o que ainda falta documentar sobre o
processo de deploy em si (comando de build, rollback, migrations).

## Alternativas consideradas

Não documentadas no momento original da decisão (ver "Honestidade"). Não assumido aqui que
nenhuma alternativa foi considerada — apenas que não há registro.

## Consequências

**Positivas (inferidas da topologia observada)**
- Elimina o risco específico que motivou o kill switch do Hub: duas cópias independentes da API
  do Kyneti (uma no Render do Hub, uma "oficial") podiam, em teoria, disputar a mesma renovação
  de OAuth do Mercado Livre caso apontassem pro mesmo banco.
- Um único host simplifica operação (sem coordenar Render + Supabase + o Hub separadamente),
  mas concentra risco: hoje não há failover - a VPS é ponto único de falha pra compute e banco
  (ver riscos).

**Negativas / custo aceito**
- **Nenhuma rotina de backup existia até este ADR ser escrito** - implementada no mesmo dia
  (`docs/runbooks/backup-postgres.md`), mas o período entre a migração e a implementação do
  backup ficou sem cobertura alguma. Risco aceito retroativamente, não por decisão explícita.
- Processo de deploy manual, sem CI, sem Dockerfile de produção versionado no repo (mesma
  lacuna que já existia no Render, carregada para a VPS).
- Sem IaC: recriar a VPS do zero hoje depende de reconstruir a topologia manualmente a partir
  deste documento e do runbook, não de um script/Terraform.

## Riscos

| Risco | Sinal de alerta | Plano se acontecer |
|---|---|---|
| VPS única sem failover - perda total do host (disco, conta Hostinger, etc.) | VPS inacessível | Backup externo (R2, pendente de configuração - ver runbook) é a única rede de segurança; sem IaC, reconstrução é manual |
| Falta de documentação do processo de deploy (comando de build, rollback) | Deploy quebra e ninguém lembra o comando exato | Documentar o processo real na próxima vez que um deploy manual acontecer (ver `docs/deploy-vps.md`, seção "O que falta documentar") |
| Resquícios da migração (`postgres-data-pg16-old-...`, `prod_supabase_url.txt`) ficam esquecidos e confundem alguém no futuro | Alguém assume que o Supabase ainda está em uso, ou apaga o Postgres 16 antigo sem confirmar que não é mais necessário | Confirmar com o Gui quando for seguro remover; até lá, documentado aqui pra não ser uma surpresa |

## Reversibilidade

Baixa a média: o Supabase antigo não foi confirmado como ainda provisionado/pago (fora do
escopo deste ADR verificar); `prod_supabase_url.txt` sugere que a connection string foi mantida,
o que ajudaria uma reversão, mas não há garantia de que o projeto Supabase ainda existe ou tem
os dados atualizados (provavelmente desatualizados desde a migração).

## Referências

- `docs/deploy-vps.md` - topologia real observada em 14/12/2026.
- `docs/deploy-render-supabase-r2.md` - topologia anterior (ver aviso de substituição no topo).
- `docs/runbooks/backup-postgres.md` - backup implementado no mesmo dia deste ADR.
- `mazzei-pro-hub` (repo externo), `supervisor.js`, comentário do `KYNETI_API_DISABLED`
  (13/12/2026).
