# Deploy em produção — VPS único (Hostinger)

Substitui, para o que está realmente em produção hoje, a topologia descrita em
`docs/deploy-render-supabase-r2.md` (Render + Supabase, mantido só como histórico — ver aviso
no topo daquele arquivo). Ver `docs/decisions/0011-migracao-render-supabase-para-vps.md` para o
porquê da migração.

**Honestidade (ver `.claude/rules/documentation.md`):** este documento registra o que foi
**inspecionado diretamente na VPS em 14/12/2026** — containers rodando, binds reais, arquivo de
Caddy real. Não é um plano, é o estado observado. Nada de valor de segredo (senha, token, chave)
foi lido ou é repetido aqui — só nomes de variável e caminhos de arquivo.

## Topologia

```
Internet
  └─ Caddy (nativo, systemd, NÃO containerizado) — TLS automático + reverse proxy
       api.kyneti.com.br          → 127.0.0.1:3006
       vps-test-api.kyneti.com.br → 127.0.0.1:3006   (mesmo destino - ambiente de teste aponta pro mesmo container hoje)
       └─ kyneti-api (container Docker, imagem kyneti-api:latest)
            publica 127.0.0.1:3006 → 3000 (interno)
            SEM bind mount (filesystem efêmero - ver "Storage" abaixo)
            └─ kyneti-postgres (container Docker, imagem postgres:18)
                 publica 127.0.0.1:5432 → 5432
                 bind mount: /opt/kyneti/postgres-data → /var/lib/postgresql/data (dado real aqui,
                   confirmado via `SHOW data_directory`, ver docs/runbooks/backup-postgres.md)
                 bind mount: /root/secrets/postgres_password.txt → /run/secrets/pg_password (ro)
```

- VPS: Hostinger, host `srv2270882.hstgr.cloud`, IP `2.25.244.169`.
- Acesso: SSH com chave (sem senha) — chave em uso pelo Gui/Claude fica fora deste repo.
- Timezone do SO: UTC.
- Ambos os containers escutam só em `127.0.0.1` — nada é exposto direto à internet sem passar
  pelo Caddy (TLS terminado ali).

## Onde cada coisa vive

| O quê | Caminho na VPS | Observações |
|---|---|---|
| Código-fonte (checkout do deploy) | `/opt/kyneti/precifica-saas` | git checkout direto na VPS - deploy é manual (ver "Como fazer deploy") |
| Variáveis de ambiente da API | `/opt/kyneti/api.env` | `DATABASE_URL`, `DIRECT_URL`, `ERP_CREDENTIALS_ENCRYPTION_KEY`, `JWT_SECRET`, `MERCADO_LIVRE_*`, `SHOPEE_*`, `STORAGE_DRIVER=r2` (confirmado ativo em runtime), `WEBHOOK_SHARED_SECRET`, entre outras — nomes confirmados por inspeção, valores nunca lidos por este documento |
| Segredos avulsos | `/root/secrets/*.txt` | `app_runtime_password.txt`, `postgres_password.txt`, `jwt_secret.txt`, `prod_supabase_url.txt` (resquício do Supabase antigo, mantido por enquanto), `fake_erp_key_smoketest.txt` |
| Dado real do Postgres | `/opt/kyneti/postgres-data` (bind mount) | ver runbook de backup |
| Dados do Postgres 16 antigo (pré-migração) | `/opt/kyneti/postgres-data-pg16-old-20261213233917` | resquício da migração Supabase→VPS/upgrade de versão do Postgres - **não apagar sem confirmar com o Gui que não é mais necessário como rede de segurança** |
| Config do Caddy | `/etc/caddy/Caddyfile` | roteia `api.kyneti.com.br` e `vps-test-api.kyneti.com.br` pro mesmo `127.0.0.1:3006` |
| Scripts operacionais | `/opt/kyneti/scripts/` | hoje só `backup-postgres.sh` (ver runbook) |
| Backups do Postgres | `/opt/kyneti/backups/` | ver runbook |

**Storage de arquivo (uploads/mídia):** `STORAGE_DRIVER=r2` confirmado ativo no processo em
produção (lido de `/proc/1/environ` do processo já rodando - um `docker exec ... echo $VAR` novo
**não** mostra isso, porque a env var é carregada via `.env`/dotenv dentro do próprio processo
Node, não no nível do container). Mídia já é externa (Cloudflare R2), não vive no disco da VPS.

## Como fazer deploy (processo manual, sem CI)

Não há pipeline de CI/CD nem Dockerfile de produção versionado neste repo para o fluxo da VPS -
mesma lacuna já registrada para o fluxo antigo do Render. O deploy observado é:

1. `git pull` dentro de `/opt/kyneti/precifica-saas` na própria VPS.
2. Rebuild da imagem `kyneti-api` (comando exato de build não documentado ainda - **pendência**,
   ver seção "O que falta documentar" abaixo).
3. Recriar o container `kyneti-api` com a imagem nova, mantendo `/opt/kyneti/api.env` como
   variáveis de ambiente.
4. Migrations do Prisma: não observado neste levantamento se rodam automaticamente no boot do
   container ou precisam de passo manual separado - **pendência**.

## O que falta documentar (lacunas conhecidas, não inventadas aqui)

- Comando exato de build/deploy (passos 2-4 acima foram inferidos da topologia, não observados
  em execução real).
- Se existe algum script de deploy (`deploy.sh` ou similar) em `/opt/kyneti/` - não encontrado
  neste levantamento, mas também não foi uma busca exaustiva de todo o diretório.
- Rollback: como voltar pra uma imagem/versão anterior do `kyneti-api` se um deploy quebrar.
- Processo de migration do Prisma em produção (`prisma migrate deploy` manual? automático no
  entrypoint do container?).

## Referências

- `docs/decisions/0011-migracao-render-supabase-para-vps.md` - por que a migração aconteceu.
- `docs/runbooks/backup-postgres.md` - backup/restore do Postgres.
- `docs/deploy-render-supabase-r2.md` - topologia anterior (histórico, substituída por este
  documento para o que está em produção hoje).
