# Backup e restore do Postgres do Kyneti (VPS) — falhas e procedimento

**Quando isto acontece:** `journalctl -t kyneti-backup-alert` tem entrada nova; `kyneti-backup.service`
aparece como `failed` em `systemctl list-units --failed`; ou — pior — nenhuma das duas coisas, porque
o timer nem rodou (VPS reiniciada, timer desabilitado, crontab perdido).
**Impacto:** nenhum imediato (produção continua servindo normal). O risco é silencioso: sem backup
válido, uma falha humana (DROP errado, migration ruim) ou perda total da VPS vira perda de dados
sem caminho de volta.

Revisado por consulta a modelo superior em 14/12/2026 (ver `docs/decisions/0010-...` para o
contexto da investigação que levou a isto). Script: `/opt/kyneti/scripts/backup-postgres.sh`
(não versionado no repo — vive só na VPS, como o resto de `/opt/kyneti`). Unidades systemd:
`kyneti-backup.service` / `kyneti-backup.timer` / `kyneti-backup-alert@.service`.

## O que o backup cobre — e o que NÃO cobre

Cobre: todo o banco `kyneti` (role dona dos dados, **não** `postgres` — ver "Fatos confirmados"
abaixo) via `pg_dump --format=custom`, mais os roles/globals (incluindo o hash de senha do
`app_runtime`) via `pg_dumpall --globals-only`.

**NÃO cobre** (confirmado por inspeção em 14/12/2026, não documentado antes):
- `ERP_CREDENTIALS_ENCRYPTION_KEY` e `JWT_SECRET` — vivem em `/opt/kyneti/api.env` (chaves
  confirmadas por nome, valores nunca lidos). Sem a primeira, um restore numa VPS nova deixa as
  credenciais de ML/Shopee/Olist guardadas no banco **ilegíveis**. Backup separado (gerenciador de
  senhas do Gui) é obrigatório — este script não faz isso.
- `/root/secrets/*.txt` (app_runtime_password, postgres_password, jwt_secret, prod_supabase_url) —
  mesma lógica, backup manual separado.
- Uploads/mídia do `kyneti-api`: confirmado em 14/12/2026 que `STORAGE_DRIVER=r2` e
  `NODE_ENV=production` estão ativos no processo em produção (via `.env` carregado em runtime —
  **não aparece** num `docker exec ... echo $VAR` comum, só lendo `/proc/1/environ` do processo já
  rodando) → mídia já é externa (Cloudflare R2), fora do escopo deste backup por não precisar estar
  dentro dele.
- A chave de criptografia do backup (`/root/secrets/backup-gpg-passphrase.txt`) — se só existir na
  própria VPS, um backup "seguro" se torna inútil numa perda total da VPS. A cópia que importa é a
  que o Gui guarda fora (gerenciador de senhas).

## Fatos confirmados em 14/12/2026 (antes inexistentes/presumidos)

- Role dona do banco e superusuário efetivo: **`kyneti`** (não `postgres` — esse role não existe
  neste cluster). Banco: **`kyneti`**.
- `data_directory` do Postgres = `/var/lib/postgresql/data`, que **é** o bind mount
  `/opt/kyneti/postgres-data` do host (confirmado via `SHOW data_directory` + `docker inspect
  --format '{{.Mounts}}'`) — ou seja, os dados reais estão no bind mount, não num volume anônimo.
  Recriar o container preserva o banco.
- Socket Unix local autentica por trust/peer sem senha (`docker exec kyneti-postgres psql -U kyneti
  ...` funciona sem `PGPASSWORD`) — por isso o script nunca passa senha na linha de comando do
  `docker exec` do host.
- 66 linhas em `pg_policies`; `relforcerowsecurity` = 0 em todas as tabelas (esperado: a aplicação
  conecta como `app_runtime`, que não é dono das tabelas — `FORCE ROW LEVEL SECURITY` só afeta o
  dono, então RLS já vale para `app_runtime` independente dessa flag).
- Tamanho do banco: ~385 MB (14/12/2026) — pequeno, 2x/dia custaria quase nada se o RPO diário vier
  a ser insuficiente.
- Timezone da VPS: UTC.

## Confirmar

1. `systemctl status kyneti-backup.service` e `systemctl list-timers kyneti-backup.timer`.
2. `journalctl -u kyneti-backup.service -n 50 --no-pager` — a última linha de sucesso tem
   `concluido com sucesso`; qualquer `ERRO:` antes disso.
3. `ls -la /opt/kyneti/backups/` — deve ter pares `*.globals.sql` + `*.db.dump` com timestamp de
   hoje (ou do último horário agendado, 03:17 UTC + jitter).

## Resolver

- *`pg_dumpall`/`pg_dump` falhou (container fora do ar, disco cheio):* resolver a causa raiz
  primeiro (ver runbook de Postgres indisponível); rodar `/opt/kyneti/scripts/backup-postgres.sh`
  manualmente depois.
- *`pg_restore --list` não validou (dump truncado):* não promove o `.partial` — o backup anterior
  continua sendo o mais recente válido. Investigar por que o dump truncou (disco cheio no meio? ver
  `df -h`) antes de rodar de novo.
- *Espaço em disco insuficiente:* o script aborta ANTES de tentar (guarda de `df`). Liberar espaço
  (ver `docker system prune`, cuidado com `/etc/cron.d/docker-image-prune` e
  `docker-builder-prune` que já fazem isso automaticamente) ou aumentar o disco da VPS.
- *Upload pro R2 pulado:* esperado até o Gui criar o bucket `kyneti-db-backups` isolado (token
  próprio, nunca o `R2_ACCESS_KEY` da aplicação) e colocar o arquivo de credenciais do curl em
  `/root/secrets/r2-backup-curl.conf` + `R2_ENDPOINT` no ambiente do systemd service (hoje: **gap
  conhecido** — backup só existe localmente na VPS, não sobrevive a perda total da VPS).
- *Dead man's switch:* hoje não existe nenhum (gap conhecido, ver "Pendências" abaixo) — nada avisa
  se o timer simplesmente não rodar. `HEALTHCHECK_URL` no ambiente do script liga isso quando o Gui
  criar a conta no healthchecks.io (ou equivalente).

## Procedimento de restore (testado manualmente em 14/12/2026)

```bash
# Container DESCARTÁVEL, nunca o kyneti-postgres de produção.
docker run -d --name kyneti-restore-test --network none \
  -e POSTGRES_PASSWORD=<qualquer-valor-temporario> -e POSTGRES_USER=postgres postgres:18
sleep 5

docker cp /opt/kyneti/backups/<TS>.globals.sql kyneti-restore-test:/tmp/globals.sql
docker cp /opt/kyneti/backups/<TS>.db.dump     kyneti-restore-test:/tmp/db.dump
docker exec kyneti-restore-test chmod 644 /tmp/globals.sql /tmp/db.dump

docker exec -u postgres kyneti-restore-test psql -U postgres -f /tmp/globals.sql
docker exec -u postgres kyneti-restore-test createdb -U postgres -O kyneti kyneti
docker exec -u postgres kyneti-restore-test pg_restore -U postgres -d kyneti /tmp/db.dump

# Validações mínimas (rodadas em 14/12/2026 contra o backup do dia, todas bateram com produção):
docker exec kyneti-restore-test psql -U kyneti -d kyneti -Atc 'select count(*) from pg_policies'
docker exec kyneti-restore-test psql -U kyneti -d kyneti -Atc 'select count(*) from information_schema.schemata'
docker exec kyneti-restore-test psql -U kyneti -d kyneti -Atc 'select count(*) from orders.orders'

# SEMPRE remover o container descartável - tem dado de produção dentro.
docker rm -f kyneti-restore-test
```

Resultado do teste de 14/12/2026: TOC válido (685 entradas), 66 políticas RLS (igual produção),
25 schemas, `orders.orders` com 17871 linhas em ambos (igual produção). Restore funcional
confirmado de ponta a ponta.

**Ainda não verificado nesse teste:** `has_table_privilege('app_runtime', ...)` (GRANTs) — tentativa
de checar travou em escaping de aspas via SSH/PowerShell, não em algo do backup em si. Repetir numa
sessão com shell direto (sem o salto Windows→SSH) antes do primeiro restore real de produção.

## Verificar

Depois de qualquer mudança neste procedimento: rodar o restore acima manualmente contra o backup
mais recente e conferir que as contagens batem com produção, antes de confiar no script sozinho.

## Escalar

Dois ou mais dias seguidos sem entrada de sucesso no journal, ou qualquer `ERRO:` que se repita.

## Pendências (ação do Gui, fora do que Claude pode fazer sozinho)

1. Criar bucket **isolado** `kyneti-db-backups` no Cloudflare R2 (privado, sem domínio público) +
   token de API **próprio**, escopado só a esse bucket (nunca reaproveitar o `R2_ACCESS_KEY` da
   aplicação). Colocar as credenciais em `/root/secrets/r2-backup-curl.conf` (formato `curl -K`,
   `--user "<access_key_id>:<secret_access_key>"`, permissão 600) e configurar regras de ciclo de
   vida por prefixo (`daily/` 14 dias, `weekly/` 8 semanas, `monthly/` 6–12 meses).
2. Gerar a frase-senha do GPG (`gpg --gen-random`, ou qualquer string longa aleatória), salvar em
   `/root/secrets/backup-gpg-passphrase.txt` (permissão 600) **e** copiar para fora da VPS (gerenciador
   de senhas) — sem isso o backup criptografado no R2 não serve pra nada numa perda total da VPS.
3. Criar conta em healthchecks.io (ou decidir outro canal — ver nota sobre um possível bot Telegram
   "Jarvis", não confirmado neste runbook) e setar `HEALTHCHECK_URL` no ambiente do
   `kyneti-backup.service` (`Environment=` ou `EnvironmentFile=`) — sem isso, nada avisa se o backup
   parar de rodar.
4. Backup manual, fora da VPS, de `ERP_CREDENTIALS_ENCRYPTION_KEY`, `JWT_SECRET` e do conteúdo de
   `/root/secrets/*.txt` — nenhum automatizado hoje.
5. (Recomendado, não obrigatório) Verificar se o plano da Hostinger inclui snapshots de VPS e
   habilitar — complementa, não substitui, o backup lógico acima.
6. (Recomendado, v1.1) Automatizar o teste de restore semanal (script acima, com as validações) em
   vez de depender de alguém rodar manualmente.
