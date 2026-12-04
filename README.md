# GlicSense

O GlicSense registra a glicemia capilar informada pelo operador e investiga a associação com sinais ópticos do protótipo. O ESP32 reserva a medição criada no site, coleta os sinais e envia as amostras para a mesma medição. O SQLite mantém as tentativas, os diagnósticos e as estatísticas. O projeto é experimental e carece de validação clínica.

## Executar o site

Use Node.js 24 LTS. O ambiente testado usa Node.js 24.13.1, npm 11.8.0 e `better-sqlite3` 12.11.1.

```powershell
npm.cmd ci
npm.cmd test
npm.cmd run simulate
npm.cmd start
```

Abra `http://127.0.0.1:3000`. Fora do PowerShell, pode usar `npm` no lugar de `npm.cmd`. O servidor usa `data/glicsense.sqlite` ou a pasta indicada por `DATA_DIRECTORY`. A instalação limpa cria o esquema v1. Para uma base existente v0, siga o [procedimento de backup e migração](docs/backup.md) antes de iniciar.

O modo local permite o cadastro e a consulta pelo computador que hospeda o servidor. O cadastro manual continua disponível pelo fluxo da sessão e pelas rotas existentes. Selecione um ESP32 configurado para abrir uma pendência ou escolha **Somente referência manual** para armazenar a referência.

## Operador e ESP32 na rede de bancada

| Variável | Uso |
| --- | --- |
| `HOST` | `127.0.0.1` por padrão. Use `0.0.0.0` na rede controlada para conectar o ESP32. |
| `PORT` | Porta HTTP, padrão `3000`. |
| `DATA_DIRECTORY` | Pasta local privada do SQLite. Separe a base de bancada e a base experimental. |
| `GLICSENSE_DEVICE_ID` | Identificador do ESP32, padrão `ESP32-PPG-PCB-01`. |
| `GLICSENSE_DEVICE_TOKEN` | Credencial Bearer da placa. A mesma credencial vai no arquivo local do firmware. |
| `GLICSENSE_OPERATOR_TOKEN` | Credencial Bearer do operador, informada na tela. Habilita também retry, cancelamento e exportações. |

As duas credenciais são obrigatórias fora do loopback. Gere valores distintos com `node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))"`. Configure as variáveis no terminal privado antes de executar `npm.cmd start`.

O simulador inicia um servidor próprio no loopback, em porta dinâmica, e usa SQLite temporário marcado como sintético. O cenário passa pela reserva, telemetria, lotes, gravação do resultado, repetição da confirmação e exportação. Ele encerra o servidor sintético ao terminar.

## Histórico compartilhado no Google Sheets

Cada PC executa o GlicSense localmente a partir deste repositório. Depois que a equipe configura a mesma planilha em cada instalação, `npm.cmd run start:sync` abre o site, consulta o histórico compartilhado e envia os novos cadastros periodicamente. Os resultados atualizam a linha da medição. O SQLite continua guardando as coletas durante quedas de internet.

Siga a [configuração da planilha e de cada PC](docs/google-sheets.md). A planilha abre no navegador e o site também mostra os registros recentes sincronizados.

## Firmware e documentação

- [Montagem, compilação e roteiro de bancada](docs/bancada.md)
- [Contrato HTTP e JSON v1](docs/api.md)
- [Backup, migração e rollback](docs/backup.md)
- [Relatório de execução e evidências](docs/execucao.md)
