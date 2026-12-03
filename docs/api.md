# Contrato HTTP e JSON v1

As rotas de sessão preservam `participantCode`, `referenceMgDl` e os campos legados `optical`, `temperatureC` e `force`. Os novos payloads usam `snake_case`. Em escritas do dispositivo, `contract_version` aceita o valor `1` e, quando omitido, assume v1. As amostras e diagnósticos seguem o ID da medição e da tentativa. O ESP32 recebe identificadores técnicos e parâmetros de tempo.

## Acesso e rotas

Envie `Authorization: Bearer <credencial>`. O servidor identifica o papel pelo token, autentica o único `device_id` habilitado e valida a associação com sessão, medição, tentativa e inicialização. O modo de operador sem token é restrito ao loopback e aos hosts locais reconhecidos. Configure o token de operador para download, retry e cancelamento. Use HTTP em uma rede de bancada controlada. Para outro cenário, providencie transporte protegido e controle de acesso adequados à rede.

| Método e rota | Papel | Resultado |
| --- | --- | --- |
| `GET /api/summary` e `GET /api/sessions` | Operador | Contagens e sessões recentes. |
| `POST /api/sessions` | Operador | Cria sessão com um código de participante. |
| `GET /api/sessions/:id` e `PATCH /api/sessions/:id` | Operador | Consulta e encerramento. O encerramento retorna 409 durante pendência ou tentativa ativa. |
| `GET /api/sessions/:id/measurements` e `POST /api/sessions/:id/measurements` | Operador | Lista e cadastra medições. Envie `referenceMgDl` e `device_id` para enfileirar. Sem `device_id` a linha fica em `LEGACY`. |
| `GET /api/devices` e `GET /api/devices/:id/status` | Operador | Disponibilidade, firmware, última telemetria e diagnóstico. |
| `GET /api/devices/:id/pending` | Dispositivo | Indica pendência por `pending`. |
| `POST /api/devices/:id/claim` | Dispositivo | Reserva atômica ou HTTP 204 quando não há pendência. |
| `POST /api/devices/:id/telemetry` | Dispositivo | Telemetria da placa, com ou sem associação a uma tentativa. |
| `PATCH /api/measurements/:id/status` | Dispositivo | Registra fase, tempo ou falha e renova a reserva em fases ativas. |
| `POST /api/measurements/:id/samples` | Dispositivo | Grava lote idempotente. |
| `PUT /api/measurements/:id/result` | Dispositivo | Confirma o resultado ou registra qualidade insuficiente. |
| `POST /api/measurements/:id/retry` e `POST /api/measurements/:id/cancel` | Operador com token | Reagenda falha ou invalidação. Cancela pendência ou tentativa ativa. |
| `GET /api/measurements` e `GET /api/measurements/:id` | Operador | Últimas 100 medições e detalhe. Use `?attempt_id=...` para consultar uma tentativa anterior. |
| `GET /api/export/measurements.csv` | Operador com token | Uma linha por medição com origem, referência, estado e estatísticas da tentativa aceita. |
| `GET /api/measurements/:id/samples.csv?attempt_id=...` | Operador com token | Uma linha por amostra da tentativa escolhida, com unidades e flags. |

Criações retornam HTTP 201. Consultas, atualizações e reenvios idempotentes retornam 200. Os erros usam `400` para formato, campo, unidade ou tipo inválido, `401` para credencial ausente ou incorreta, `403` para acesso fora do papel ou dispositivo, `404` para identificação ou rota inexistente, `409` para conflito de fila, tentativa, estado, dados ou qualidade, `413` para tamanho excedente e `500` para falha interna.

| Corpo JSON | Limite de bytes |
| --- | ---: |
| Claim | 4 096 |
| Status, telemetria, resultado | 8 192 |
| Lote de amostras | 12 288, até 16 amostras |
| Cadastro web | 16 384 |

## Reserva, fase e tempo

Envie `{"contract_version":1,"boot_id":"boot-sim-001","firmware_version":"simulator-1.0"}` ao endpoint de claim. Exemplo de resposta sintética.

```json
{
  "contract_version": 1,
  "device_id": "ESP32-PPG-PCB-01",
  "session_id": 12,
  "measurement_id": 35,
  "attempt_id": "f9bdf778-2793-46af-8ef0-44117beebda5",
  "boot_id": "boot-sim-001",
  "status_coleta": "WAITING_FINGER",
  "elapsed_ms": 0,
  "lease_expires_at": "2026-12-02T23:00:00.000Z",
  "timing": {
    "finger_stable_ms": 1000,
    "stabilization_ms": 5000,
    "collection_ms": 30000,
    "sample_interval_ms": 500,
    "wait_finger_ms": 60000,
    "lease_ms": 90000
  }
}
```

```mermaid
stateDiagram-v2
  PENDING --> WAITING_FINGER
  WAITING_FINGER --> STABILIZING
  STABILIZING --> COLLECTING
  COLLECTING --> PROCESSING
  PROCESSING --> UPLOADING
  UPLOADING --> COMPLETED
  UPLOADING --> INVALID: qualidade insuficiente
  ERROR --> PENDING: retry autorizado
  INVALID --> PENDING: retry autorizado
```

Status de fase recebe os cinco identificadores (`device_id`, `session_id`, `measurement_id`, `attempt_id`, `boot_id`), `status_coleta` e `elapsed_ms` crescente desde o início local da tentativa. O servidor verifica as durações mínimas nas transições. O firmware inicia as janelas de estabilização e captura após o ACK da fase. Atualizações da fase atual renovam a reserva. Um claim repetido pelo mesmo boot recebe a mesma tentativa ativa. Outro boot recebe 409 até a tentativa expirar ou ser cancelada. O servidor expira a tentativa ao processar a próxima requisição autorizada, registra `ERROR / LEASE_EXPIRED` e exige retry para aquele registro.

Em fase ativa, o dispositivo pode registrar `ERROR` ou `INVALID` com `failure_reason` e `snapshot`. Motivos aceitos incluem `FINGER_REMOVED`, `FINGER_TIMEOUT`, `SENSOR_FAILURE`, `QUALITY`, `BUFFER_FULL`, `RESULT_REJECTED` e `NETWORK_TIMEOUT`. Se a captura começou, envie `capture_started_ms` e `duration_ms` na atualização de falha. O operador pode cancelar pendências ou fases ativas. A tentativa e as amostras já persistidas ficam no histórico. Uma medição concluída permanece imutável pelas rotas do dispositivo.

## Telemetria

Envie o `device_id` em igualdade com a rota, `event_id` único, `firmware_version`, `uptime_ms`, `modo`, `dedo_detectado`, `saude_geral`, `dados` e `diagnostico`. Os modos disponíveis são `ATIVO`, `STANDBY` e `BANCADA`. Estados da placa são `OK`, `ALERTA`, `FALHA` e `DESCONHECIDO`. Em diagnóstico, envie `max30105`, `ads1115`, `mcp6002_bpw`, `mosfet_940`, `lcd` e `wifi_rssi` em dBm ou nulo. O servidor aceita o formato original sem evento fora de coleta e atribui um ID. Use `event_id` para idempotência.

O servidor registra `received_at` em UTC. `uptime_ms` é o contador da placa. Para associar telemetria a uma coleta, envie os cinco identificadores, `status_coleta` e `elapsed_ms`. No status de falha e no resultado, o objeto `snapshot` ou `diagnostico_final` contém a mesma telemetria, começando em `event_id` e omitindo os identificadores e a versão. Fora da coleta, o evento se vincula ao dispositivo. Uma repetição com o mesmo ID e conteúdo recebe a confirmação anterior.

O firmware publica telemetria a cada 3 s fora das janelas ópticas, ou quando muda a saúde da placa. Após 15 s sem telemetria, `online` passa a falso e a última leitura continua visível com seu horário. Simultaneamente, `acquiring` indica janela de estabilização ou coleta esperada, com margem de 6 s. Durante a janela, a interface mostra progresso estimado pelo relógio do servidor.

## Amostras e unidades

Use os cinco identificadores, `batch_id` estável e `samples`. O índice começa em 0. O tempo `t_ms` é relativo ao início da captura, crescente por índice e inferior à janela configurada. Lotes podem chegar fora de ordem. Identidade e conteúdo repetidos confirmam a persistência sem duplicação. Índices conflitantes ou tempos invertidos rejeitam o lote em transação.

```json
{
  "contract_version": 1,
  "device_id": "ESP32-PPG-PCB-01",
  "session_id": 12,
  "measurement_id": 35,
  "attempt_id": "f9bdf778-2793-46af-8ef0-44117beebda5",
  "boot_id": "boot-sim-001",
  "batch_id": "batch-0",
  "samples": [
    {
      "sample_index": 0,
      "t_ms": 0,
      "amostra_valida": true,
      "flags": [],
      "dados": {
        "max_ir_bruto": 124580,
        "max_red_bruto": 109320,
        "max_ir_filtrado": 124110.4,
        "max_red_filtrado": 108950.2,
        "mcp_base_v": 1.652,
        "mcp_jitter_mv": 4.2,
        "led940_on_v": 1.945,
        "led940_delta_mv": 293.0
      }
    }
  ]
}
```

| Canal | Definição |
| --- | --- |
| `max_ir_bruto` e `max_red_bruto` | Contagens inteiras de 0 a 262143 do mesmo par FIFO. |
| `max_ir_filtrado` e `max_red_filtrado` | Contagens do par após EMA de alfa 0,25. |
| `mcp_base_v` | Em coleta, EMA de alfa 0,20 da mediana das bases de cinco ciclos OFF–ON–OFF. Em repouso, mediana de tensão ambiente. |
| `mcp_jitter_mv` | Máximo menos mínimo das cinco bases, convertido para mV. |
| `led940_on_v` | Mediana em V das cinco leituras com LED ligado. |
| `led940_delta_mv` | EMA de alfa 0,25 da mediana dos deltas ON menos base, em mV e com sinal. |

O contrato verifica unidades e faixa representável. A faixa dos canais em V é ±4,096 V. Jitter vai de 0 a 8192 mV e delta de −8192 a 8192 mV. Cada amostra válida requer os oito canais. Para amostra inválida, envie canais nulos e flags, por exemplo `NO_FRESH_SAMPLE`. Temperatura e força ficam opcionais no cadastro legado.

## Resultado e análise

O PUT recebe os identificadores, `firmware_version`, `capture_started_ms`, `duration_ms`, `timing`, `sample_count`, `valid_count`, `discarded_count`, `sensor_config`, `quality_flags`, `diagnostico_final` e `statistics: "server"`. Veja o exemplo executável em [scripts/simulate.js](../scripts/simulate.js). O servidor confere sequência, contagens, versão, parâmetros e janela. A referência vem exclusivamente do operador. Resultados com dados suficientes e diagnóstico compatível recebem `COMPLETED`. Com o perfil inicial, o critério requer pelo menos 48 amostras válidas, cobertura do início e do fim dentro de 1 s e duração de 30 a 32 s. São critérios operacionais de bancada.

Após o commit SQLite, a API responde com os IDs e `COMPLETED`. Em qualidade insuficiente, grava `INVALID` e responde 409. Uma repetição de resultado com os mesmos campos e valores normalizados recebe a mesma confirmação após a expiração da reserva. Uma versão divergente do resultado retorna 409.

O servidor usa média, mediana, mínimo, máximo, contagens e desvio padrão amostral com denominador N−1. Valores ausentes são nulos e o desvio fica nulo com menos de duas amostras. A moda discreta agrupa por 1 contagem e fica nula quando há empate ou nenhuma repetição. Canais contínuos têm moda e resolução nulas. As estatísticas das tentativas inválidas ficam disponíveis apenas no detalhe e suas medianas ficam fora da projeção de resultados aceitos.

Para análise exploratória, use um resumo por coleta válida, separe resultados por origem e indique a amostra efetiva, a dispersão e a dependência de repetições do mesmo participante. Registre previamente os canais e as regras de inclusão. As estatísticas ópticas descrevem a coleta e carecem de validação clínica.
