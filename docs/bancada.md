# Integração com o circuito físico

## Conferência da placa

O perfil de compilação é `esp32dev` com Arduino e monitor Serial em 115200. Confirme a placa e o conversor USB antes de gravar. Use o esquemático e a PCB da equipe para conferir alimentação, terra comum, níveis lógicos e componentes com o responsável técnico.

| Módulo | Configuração usada pelo firmware |
| --- | --- |
| Barramento I²C | SDA em GPIO 21, SCL em GPIO 22 e clock de 100 kHz. |
| MAX30105 | Endereço `0x57`. IR em espera, IR e RED em atividade. Limiar de entrada IR 25000 com duas leituras, saída 45000 com três leituras. |
| ADS1115 | Endereço `0x48`, canal A0, `GAIN_ONE` e `RATE_ADS1115_860SPS`. |
| MCP6002 e BPW34 | Estágio analógico existente. Confira a tensão base, a faixa útil, a polaridade do delta e o jitter. |
| MOSFET e LED de 940 nm | Gate em GPIO 25, LOW em repouso, sem ADS e em falha. Conferir a proteção e a forma de onda com instrumentação. |
| LCD I²C 16×2 | Endereço `0x27` ou `0x3F`, identificado no início ou na reconexão. |

As amplitudes do MAX são `0x14` em espera e `0x3F` em atividade. A configuração original usa média de 4, dois LEDs, taxa configurada de 100 SPS, pulso de 411 µs e faixa de ADC 4096. A leitura integrada usa o último par IR/RED disponível no FIFO. Meça o efeito da mudança de amplitude e a sincronização do par com a janela do ADS na placa.

O firmware mantém cinco ciclos OFF–ON–OFF por leitura de 940 nm, com espera de 6 ms em OFF e 7 ms em ON antes da conversão. Um temporizador de software solicita LOW após 10 ms se a conversão bloquear. Confira duração, corrente, temperatura, isolamento e funcionamento do corte no circuito. A resposta óptica é um diagnóstico indireto do estágio analógico.

## Servidor e configuração local

1. Crie uma pasta privada de dados exclusiva para a bancada. Use o procedimento de [backup](backup.md) para qualquer base existente. Use um código de participante de bancada para os testes de fluxo e mantenha essa pasta fora do ambiente de coleta experimental.
2. Configure `HOST=0.0.0.0`, a porta, `DATA_DIRECTORY` e as credenciais descritas no [README](../README.md). Execute `npm.cmd start`. Confira o endereço IPv4 LAN com `ipconfig` e o acesso local pelo navegador.
3. Restrinja a regra de firewall ao perfil e aos endereços da rede de teste. Verifique se o Wi-Fi permite comunicação entre o ESP32 e o servidor. Mantenha o serviço no segmento de bancada, sem encaminhamento de portas na Internet.
4. Copie `include/config.example.h` para `include/config.local.h`. Preencha `WIFI_SSID`, `WIFI_PASS`, `API_BASE_URL` com o IP LAN do servidor e a porta, `DEVICE_ID` e `API_TOKEN`. A URL contém apenas origem e porta, por exemplo `http://192.168.1.100:3000`. Mantenha o arquivo e binários personalizados em armazenamento privado.
5. Comece com a integração desabilitada. Depois de conferir o circuito na bancada, habilite `HABILITAR_WIFI` e `HABILITAR_ENVIO_API`, recompile e teste com a base isolada. Para diagnóstico independente, `HABILITAR_TESTE_BANCADA` habilita o comando Serial `t` em repouso. O dispositivo suspende novas reservas enquanto o modo de bancada está ativo.

```powershell
Copy-Item -LiteralPath include/config.example.h -Destination include/config.local.h
git check-ignore include/config.local.h
pio run -e esp32dev
pio device list
```

Após confirmar a porta e o modelo, substitua `COMx` pela porta do adaptador correspondente. A gravação e a leitura serial são etapas físicas.

```powershell
pio run -e esp32dev -t upload --upload-port COMx
pio device monitor -p COMx -b 115200
```

Se o atalho `pio` estiver indisponível no Windows, use o interpretador Python onde PlatformIO está instalado, com `python -m platformio` e os mesmos argumentos.

## Coleta e sequência do LCD

Cadastre a referência no site e selecione o dispositivo. O mesmo ID acompanha progresso, resultado e diagnóstico. O firmware exige primeiro ausência estável e depois presença estável. O LCD pode ficar offline com alerta, usando a interface web e o operador para orientar a coleta.

| Situação | Linha 1 | Linha 2 |
| --- | --- | --- |
| Sem pendência | NOVO PACIENTE | Cadastre glicose |
| Dedo anterior | RETIRE O DEDO | Aguardando... |
| Aguardando presença | POSICIONE DEDO | Aguardando... |
| Estabilização | ESTABILIZANDO | Restante: 05s |
| Captura | COLETANDO... | Restante: 30s |
| Processamento | PROCESSANDO | Aguarde... |
| Upload | ENVIANDO DADOS | Aguarde... |
| Resultado confirmado | COLETA CONCLUIDA | Retire o dedo |
| Retirada precoce | DEDO REMOVIDO | Tente novamente |
| Rede indisponível | SEM CONEXAO | Reconectando... |
| Sensor essencial | ERRO NO SENSOR | Verifique cabo |

O firmware suspende requisições HTTP durante as janelas ópticas e guarda até 128 amostras em RAM. A fase é confirmada antes de abrir a janela, e o ESP32 só exibe conclusão ao receber o ACK do resultado. O objetivo inicial é uma leitura agregada a cada 500 ms. Use `t_ms` para calcular a cadência e a cobertura efetivas. A leitura é de intensidade agregada. Para um estudo de forma de onda PPG, projete um protocolo de amostragem e sincronização dedicado.

Na desconexão, o dispositivo guarda as amostras em RAM enquanto tenta reenviar. Um reboot perde dados ainda em RAM e conserva as amostras já confirmadas no servidor. A API mantém a tentativa original e libera nova tentativa após expiração ou cancelamento. Em caso de cancelamento pelo site durante uma janela sem HTTP, retire o dedo para interromper o pulso local. A placa recebe a rejeição do servidor quando retoma as requisições.

## Checklist de bancada

- [ ] Confirmar modelo, adaptador USB, pinagem, alimentação e a versão informada no Serial.
- [ ] Observar GPIO 25 em repouso, com falha do MAX, com falha do ADS e no final do ciclo.
- [ ] Medir corrente, tensão, exposição óptica, duração e repetição de pulsos com o responsável técnico. Verificar a resposta do corte durante falha de comunicação com o ADS.
- [ ] Confirmar limiares de dedo, estabilidade, saturação, alinhamento dos sensores, posição do fotodiodo e luz ambiente.
- [ ] Conferir as duas linhas do LCD, a contagem, a retirada anterior, a retirada durante captura e o comportamento com LCD offline.
- [ ] Conferir rede LAN, diagnóstico no modo ocioso, perda de rede, retomada, reboot e expiração. Verificar que o LCD conclui somente após ACK.
- [ ] Comparar tempos e canais dos CSVs com o circuito. Registrar cadência real, perdas, jitter, limites aferidos, bytes dos lotes e menor heap livre informado pelo Serial.
- [ ] Antes de envolver pessoas, validar segurança do circuito e obter consentimento e autorização pelo protocolo institucional aplicável.

Referências de implementação. [PlatformIO para esp32dev](https://docs.platformio.org/en/latest/boards/espressif32/esp32dev.html), [Wi-Fi no Arduino ESP32](https://docs.espressif.com/projects/arduino-esp32/en/latest/api/wifi.html), [MAX3010x da SparkFun](https://github.com/sparkfun/SparkFun_MAX3010x_Sensor_Library), [ADS1X15 da Adafruit](https://github.com/adafruit/Adafruit_ADS1X15).
