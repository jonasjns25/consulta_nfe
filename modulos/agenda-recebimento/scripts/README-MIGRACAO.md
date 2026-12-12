# Migração Python → `ar_*`

Script único e reexecutável: `migrar-agenda-python.js`.

## Como rodar

Na raiz do Consulta NF-e:

```bat
node modulos/agenda-recebimento/scripts/migrar-agenda-python.js --dry-run
node modulos/agenda-recebimento/scripts/migrar-agenda-python.js --loja=CNPJDALOJA
node modulos/agenda-recebimento/scripts/migrar-agenda-python.js
```

## Conexão

| Destino | Origem | SAC (só leitura, opcional) |
| --- | --- | --- |
| `CONFNF_*` (ou `AR_MIG_DEST_*`) do `.env` do Consulta | `AR_MIG_SOURCE_*` ou `DB_APP_*` em `C:\Projetos\agenda_recebimento\backend\.env` | `sac.fornece` no mesmo MySQL, ou `AR_MIG_SAC_*` / `DB_*` |

Opcional: `AR_MIG_SOURCE_ENV=caminho\para\.env`.

## O que migra

1. `fornecedor_extendido` + `tempo_medio_fornecedor` → `ar_fornecedor`
2. `fornecedor_horario_fixo` → `ar_agenda` (recorrente, dias agrupados)
3. `loja_parametros` → `ar_parametro` (tolerância + janela)
4. Agendamentos / check-ins / logs / devoluções → `ar_carga` + `ar_carga_log` (+ `ar_motorista`)
5. Enrich: `ar_fornecedor.nome` / `ar_agenda.fornecedor_nome` vazios ← `sac.fornece` (`FANTASIA`/`RAZAO`) — **só SELECT** no SAC

Não migra: docas múltiplas, sync de pedidos, portal entregador, prioridade numérica, chaves NF (`ar_carga_nf` vazio — origem não guarda chave).

## Dry-run e idempotência

```bat
node modulos/agenda-recebimento/scripts/migrar-agenda-python.js --dry-run
```

`--dry-run` conta e imprime; não grava. Upserts por CNPJ, telefone, `loja_id` e, para cargas, log `migracao_python` com `agendamento_id=<id>`. Segunda execução não duplica. Enrich de nome só preenche onde o nome ainda está vazio.

## Status (9 → 7)

Ver comentário no topo do script. `CANCELADO` e status só de pedido sem check-in são ignorados.

## `AR_MONITOR_TOKEN`

Independente da migração: no `.env` do Consulta, defina `AR_MONITOR_TOKEN` e abra `/agenda-recebimento/monitor.html?token=…` (ver `env.sample`).
