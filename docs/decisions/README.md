# docs/decisions — ADRs

Registros de decisão arquitetural (*Architecture Decision Records*).

## Quando abrir um ADR

Quando a decisão **restringe o futuro**: escolha de biblioteca ou framework, mudança de
fronteira entre módulos, estratégia de dados, modelo de autorização, mecanismo de integração,
ou abandono de uma alternativa que foi seriamente considerada.

Não abra ADR para: escolha de nome de variável, refatoração local, correção de bug.

## Convenções

- Arquivo: `NNNN-slug-curto.md`, numeração sequencial de quatro dígitos, **nunca reutilizada**.
- Template: `.claude/skills/product-engineering-studio/templates/adr.md`.
- ADR não se apaga. Se for superado, mude o `Status` para `substituído por ADR-NNNN` e crie o novo.
- Toda decisão tem data e o custo aceito escrito.

## Índice

| # | Título | Status | Data |
|---|---|---|---|
| [0001](./0001-sistema-de-engenharia-claude.md) | Sistema de engenharia do Claude Code | aceito | 2026-08-02 |
| [0002](./0002-configuracao-do-eslint.md) | Configuração do ESLint e baseline de avisos | aceito | 2026-08-03 |
| [0003](./0003-olist-api-v3-sync-incremental.md) | Sync do Olist pela API v3, incremental e híbrido | proposto | 2026-10-12 |
| [0009](./0009-refresh-oauth-single-flight-em-processo.md) | Renovação de token OAuth single-flight por tenant, só dentro do processo | aceito | 2026-12-14 |
| [0010](./0010-cadeias-oauth-independentes-kyneti-hub.md) | Kyneti e Mazzei Pro Hub mantêm cadeias OAuth independentes do Mercado Livre | aceito | 2026-12-14 |
| [0011](./0011-migracao-render-supabase-para-vps.md) | Migração da API de Render+Supabase para VPS único (Hostinger) | aceito | 2026-12-14 |

> Índice incompleto entre 0004–0008 (gap pré-existente, não corrigido nesta tarefa).
