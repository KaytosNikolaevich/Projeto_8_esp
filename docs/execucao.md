# Relatório de execução

Execução em 02/12/2026 no Windows. O GitHub confirmou acesso de leitura e escrita ao repositório `KaytosNikolaevich/Projeto_8_esp`, com `main` como padrão.

## Origem e backup

- Checkout inicial do espaço de trabalho sem commits, remote ou arquivos fora de `.git`. Desenvolvimento em clone novo na branch local `feature/glicsense-esp32-integration`, a partir de `878bf9f7ab51240b45fb3c889adabbd225996018`. A árvore desse commit é `c53a0373b4a116410baca3a47ac91077e417ed77`.
- Espelho privado com três commits, bundle, referências, SHA-256 e manifesto. `git fsck --full` e `git bundle verify` passaram. Um clone pelo bundle passou no `fsck` e na comparação de todas as refs. A `main` restaurada correspondeu ao commit de origem. O histórico anunciado não apresentou objetos Git LFS ou submódulos.
- Base SQLite real ausente nos caminhos pesquisados e `DATA_DIRECTORY` indefinido. O teste fez backup de um SQLite v0 sintético em WAL com a conexão de origem aberta, migração v1 em uma cópia separada, novo backup v1 e restauração v0. O servidor original, restaurado pelo bundle, respondeu com os mesmos IDs, referência e JSON da medição de teste.

## Implementação

| Commit | Arquivos e resultado |
| --- | --- |
| `83a4d37` | `server.js`, `database/` e `lib/` implementam migração, reserva, dados da tentativa, autenticação, estatísticas e exportações. `scripts/simulate.js` e `test/` reproduzem o fluxo e as falhas com dados sintéticos. |
| `a12114a` | `index.html`, `app.js` e `styles.css` acrescentam seleção do ESP32, status, diagnóstico, histórico, tentativas, retry e CSV ao fluxo existente. |
| `d6b71b1` | `src/main.cpp`, `src/capture.cpp`, `src/integracao.cpp`, `include/` e `platformio.ini` integram o firmware atual com aquisição temporizada, FIFO do MAX, filtros separados, rede, tentativas e LCD. `test/firmware/capture_test.cpp` verifica o controlador. |
| Documentação | `README.md`, `docs/` e `scripts/backup-sqlite.py` registram contrato, execução, backup validado, rollback e integração física. |

## Evidências

Os logs ficam na pasta privada do manifesto. O navegador e a API usaram dados sintéticos. As capturas de tela incluem uma condição offline induzida pela alteração somente da data de telemetria da fixture.

| Verificação | Resultado | Evidência |
| --- | --- | --- |
| Linha de base do site | `npm.cmd ci` e 5 testes originais aprovados. Node.js 24.13.1, npm 11.8.0 e `better-sqlite3` 12.11.1. | `baseline-npm-ci.log` e `baseline-npm-test.log` |
| Firmware original | Compilação de `878bf9f` no checkout restaurado com `esp32dev` e Espressif 32 6.13.0. RAM estática 13,4% e flash 57,6%. | `baseline-platformio-6.13.log` |
| Site integrado | `npm.cmd test` aprovou 16 testes. Inclui instalação, migração, rerun, compatibilidade, reserva concorrente, fases, retirada, MAX/ADS, saturação e jitter sintético, LCD, expiração, autorização, lotes, replay, estatísticas e CSV. | `final-npm-test.log` |
| Simulação do ESP32 | `npm.cmd run simulate` concluiu na mesma medição, com 60 amostras, oito canais, dois eventos associados, dois CSVs e reenvio idempotente do resultado após descarte do primeiro ACK no cliente. O lote sintético de 12 amostras mediu 3.420 bytes. | `final-simulator.log` e `qa-json-bytes.log` |
| Restauração SQLite | `scripts/backup-sqlite.py` verifica integridade e chaves estrangeiras, versões 0 e 1 e contagens. API restaurada em loopback preservou a linha legada. | `qa-rollback.log` e manifestos sintéticos pré e pós-migração |
| Browser | Playwright em Microsoft Edge 158.0.4370.45 validou login, formulário durante polling, bloqueio do encerramento, retry, progresso, conclusão, detalhe, diag online/offline, downloads CSV, escape HTML e largura de 390 px. Nenhum erro JavaScript registrado. | `qa-interface.log` e capturas `interface-desktop-sintetica.png` e `interface-mobile-sintetica.png` |
| Firmware integrado | PlatformIO Core 6.2.0 compilou o perfil padrão e uma cópia com a rede habilitada e valores fictícios. Na compilação habilitada, a RAM estática ocupou cerca de 16% e a flash cerca de 65%. | `final-platformio.log`, `final-platformio-rede-habilitada.log` e `firmware-bin-sha256.txt` |
| Controlador do firmware | Cinco cenários aprovados em C++11 com Zig 0.17.1 e Node WASI. Cobrem temporização, rollover, confirmação tardia, retirada, sensor indisponível, falha de qualidade, espera expirada, lacunas e leituras antigas de presença. | `firmware-controller-test-wasi.log` |
| Dependências e Git | `npm.cmd audit --omit=dev` retornou zero vulnerabilidades na execução. `git diff --check` passou e `git check-ignore` conferiu a exclusão de credenciais locais, SQLite, WAL e bundles. As constantes Wi-Fi e API encontradas no histórico eram placeholders. | `final-npm-audit.log` e `qa-git.log` |

O PlatformIO foi chamado via `python -m platformio run -e esp32dev`. O Controle de Aplicativo do Windows bloqueou o atalho `pio.exe` e a execução do binário de teste Windows recém-gerado. A compilação para ESP32 funcionou pelo módulo Python e os mesmos testes C++ foram executados como WebAssembly em WASI. A resolução automática original tentou instalar a plataforma 9.0.0 com Arduino 4 e levou mais tempo na distribuição do toolchain. A plataforma 6.13.0 com Arduino 2.0.17 foi fixada para reproduzir a linha de base e os builds finais no mesmo ambiente. A redefinição de `I2C_BUFFER_LENGTH` pela biblioteca SparkFun foi observada nos builds original e integrado.

| Dependência de firmware resolvida | Versão |
| --- | --- |
| Plataforma Espressif 32 | 6.13.0 |
| Arduino ESP32 | 2.0.17, pacote `3.20017.241212+sha.dcc1105b` |
| Xtensa ESP32 GCC | `8.4.0+2021r2-patch5` |
| SparkFun MAX3010x | 1.1.2 |
| Adafruit ADS1X15 e BusIO | 2.6.2 e 1.17.4 |
| LiquidCrystal_I2C | 1.1.4 |
| ArduinoJson | 7.4.3 |
| esptool.py | 4.11.0 |

## Validação física

O computador expôs portas Serial Bluetooth e nenhuma porta USB identificada como a placa. O ensaio em bancada permanece pendente e está detalhado em [bancada.md](bancada.md). Confirme modelo e firmware gravado, Wi-Fi real, pinagem, pulsos e seu corte, sincronização, taxa efetiva, heap em operação, estabilidade de presença, limiares e LCD. Os testes sintéticos usam valores ilustrativos e o equipamento é experimental. A base real só deve ser migrada no ambiente responsável após o backup validado descrito em [backup.md](backup.md).
