# API ou Postgres indisponível (VPS) — diagnóstico e recuperação

**Quando isto acontece:** `api.kyneti.com.br` não responde ou responde com 5xx; cliente relata
erro ao usar o Kyneti; monitoramento externo (se/quando existir — ver "Gap conhecido" abaixo)
acusa a API fora do ar.
**Impacto:** depende do que caiu — ver "Confirmar" para diferenciar API de Postgres.

Escrito em 14/12/2026 a partir da topologia real confirmada por inspeção direta na VPS (ver
`docs/deploy-vps.md`). Honestidade: este runbook ainda **não foi exercitado contra uma queda
real** — os comandos foram validados individualmente (status dos serviços, restart policy), não
o cenário completo de recuperação.

## Topologia (resumo - ver docs/deploy-vps.md para o completo)

```
Caddy (systemd, nativo) → 127.0.0.1:3006 → container kyneti-api → container kyneti-postgres (127.0.0.1:5432)
```

Ambos os containers (`kyneti-api`, `kyneti-postgres`) têm `restart: unless-stopped` — se o
processo dentro do container morrer, o Docker reinicia sozinho. `docker` e `caddy` estão
habilitados no systemd (sobrevivem a reboot da VPS). **Isso cobre crash simples**, não cobre:
disco cheio, banco corrompido, container preso num crash loop, certificado TLS expirado, ou a
aplicação "rodando" mas travada (pool de conexão esgotado, deadlock).

## Gap conhecido (honestidade, não escondido)

- **Não existe monitoramento externo da API hoje.** Ninguém/nada observa `api.kyneti.com.br`
  de fora da VPS. A primeira indicação de queda é, hoje, um cliente reclamando.
- **`AlertService` em produção só loga no console** (`console-alert.service.ts`) — um alerta de
  falha de integração/job vira uma linha em `docker logs kyneti-api`, não uma notificação.
  Mesmo padrão de gap já documentado em `docs/runbooks/backup-postgres.md`.
- Recomendado (não implementado): um healthcheck externo simples (ex.: UptimeRobot, mesmo
  healthchecks.io cogitado pro backup) batendo em `api.kyneti.com.br/api/health` a cada alguns
  minutos — decisão e configuração do Gui, mesma lógica do dead man's switch do backup.

## Confirmar

1. **De fora da VPS:** `curl -I https://api.kyneti.com.br/api/health` (ou rota de health real do
   projeto, se o nome for outro - conferir `apps/api/src/main.ts`/módulo de health). Sem
   resposta ou 5xx → segue pra VPS. 2xx → o problema pode ser de rede/DNS do lado do cliente,
   não da infra.
2. **Dentro da VPS** (`ssh` — ver `docs/deploy-vps.md` para acesso):
   - `systemctl status caddy` — Caddy de pé? `journalctl -u caddy -n 50 --no-pager` pra erros de
     certificado/bind de porta.
   - `docker ps` — os dois containers (`kyneti-api`, `kyneti-postgres`) aparecem como `Up`? Um
     reiniciando em loop (`Restarting`) é diferente de simplesmente parado.
   - `docker logs --tail 100 kyneti-api` e `docker logs --tail 100 kyneti-postgres` — erro mais
     recente antes da queda.
   - `df -h /` — disco cheio é causa comum de Postgres/containers travarem.

## Resolver

- *Caddy de pé, `kyneti-api` fora/reiniciando:* `docker logs kyneti-api` pra causa. Se for erro
  de conexão com o banco, checar `kyneti-postgres` primeiro (abaixo). Se for erro de código
  (exceção não tratada na subida), `docker restart kyneti-api` resolve o sintoma mas não a
  causa - investigar antes do próximo deploy.
- *`kyneti-postgres` fora:* `docker logs kyneti-postgres`. Causas prováveis: disco cheio (ver
  `df -h`, limpar com `docker system prune` com cuidado - já existem `/etc/cron.d/
  docker-image-prune` e `docker-builder-prune` rodando isso automaticamente, então se o disco
  encheu mesmo assim o problema é outro) ou dado corrompido (raro, mais grave - ver "Escalar").
  `docker restart kyneti-postgres` só depois de entender a causa - reiniciar um Postgres com
  dado corrompido pode mascarar o problema até o próximo restart falhar de vez.
- *Disco cheio:* `df -h /` mostrava 183G livres de 193G em 13/12/2026 (ver histórico da
  investigação de backup) - se isso mudou muito, investigar o que cresceu (`du -sh /opt/kyneti/*
  /var/lib/docker/*`) antes de simplesmente apagar algo.
- *Certificado TLS expirado/falhando:* Caddy renova automaticamente (Let's Encrypt) - uma falha
  aqui geralmente é falta de conectividade de saída da VPS na porta 80/443 no momento da
  renovação, não falta de ação manual. `journalctl -u caddy` mostra a tentativa.
- *Dado do Postgres parece perdido/corrompido além de reparo simples:* **não improvisar** -
  seguir `docs/runbooks/backup-postgres.md` pro restore mais recente, confirmando primeiro que
  o backup existe e passou na validação (`pg_restore --list`) antes de qualquer ação destrutiva
  no container de produção.

## Verificar

`curl -I https://api.kyneti.com.br/api/health` (ou rota equivalente) volta 2xx; cliente que
reportou o problema confirma resolvido; `docker ps` mostra os dois containers `Up` e estáveis
(não reiniciando) por pelo menos alguns minutos.

## Escalar

Qualquer cenário que exija restaurar o Postgres de um backup (dado corrompido, perda do volume) -
**parar e confirmar com o Gui antes de qualquer ação destrutiva no container/dado de produção**,
mesmo com backup validado disponível. Também escalar se a causa raiz não for óbvia depois dos
passos acima - não ficar reiniciando containers "pra ver se resolve" sem entender o porquê.
