#include <Arduino.h>
#include <Wire.h>
#include <WiFi.h>
#include <Adafruit_ADS1X15.h>
#include "MAX30105.h"
#include <LiquidCrystal_I2C.h>
#include <driver/gpio.h>
#include <esp_timer.h>
#include "config.h"
#include "integracao.h"

using glicsense::Phase;

// =========================================================================
// OBJETOS DE HARDWARE
// =========================================================================
Adafruit_ADS1115 ads;
MAX30105 maxSensor;
LiquidCrystal_I2C* lcd = nullptr;
uint8_t enderecoLCD = 0;

// =========================================================================
// ESTRUTURAS DE DADOS E DIAGNOSTICO
// =========================================================================
struct StatusHardware {
  bool maxOnline  = false;
  bool adsOnline  = false;
  bool lcdOnline  = false;
  bool wifiOnline = false;

  const char* maxStatus    = "OFFLINE";
  const char* adsStatus    = "OFFLINE";
  const char* mcpStatus    = "INDISPONIVEL";
  const char* mosfetStatus = "STANDBY";
  const char* lcdStatus    = "OFFLINE";
  const char* saudeGeral   = "FALHA";

};

struct LeituraSensores {
  bool     dedoDetectado      = false;
  uint32_t irBruto            = 0;
  uint32_t redBruto           = 0;
  float    irFiltrado         = NAN;
  float    redFiltrado        = NAN;

  float    mcpBaseV           = NAN;
  float    mcpBaseFiltradoV   = NAN;
  float    mcpJitterV         = NAN;
  float    ledOnV             = NAN;
  float    delta940Mv         = NAN;
  float    delta940FiltradoMv = NAN;
};

StatusHardware hw;
LeituraSensores dados;

// Controle de estado e temporizadores (nao-bloqueantes)
bool filtroOpticoIniciado = false;
bool filtroAnalogicoIniciado = false;
bool modoTesteBancada     = false; // Comando 't' no Serial forca pulso 940nm sem dedo
bool leituraMaxNova       = false;
bool leituraAnalogicaNova = false;
bool ledLido              = false;
bool lcdPrecisaRedesenhar  = true;
int  debounceEntradaDedo  = 0;
int  debounceSaidaDedo    = 0;

uint32_t ultimaTentativaWifi = 0;
uint32_t ultimoMaxValido = 0;
uint32_t ultimaMudancaLedMax = 0;
bool maxEstabilizando = false;
esp_timer_handle_t cortePulso = nullptr;
portMUX_TYPE mutexPulso = portMUX_INITIALIZER_UNLOCKED;
bool pulsoExpirou = false;

// Limita a exposição a um bloqueio do I2C durante o pulso normal de 7 ms + conversão.
constexpr uint32_t CORTE_PULSO_US = 10000;
constexpr uint32_t TIMEOUT_CONVERSAO_US = 4000;

// =========================================================================
// UTILITARIOS: I2C E FILTROS DIGITAIS
// =========================================================================
bool dispositivoI2CPresente(uint8_t endereco) {
  Wire.beginTransmission(endereco);
  return (Wire.endTransmission() == 0);
}

float calcularMediana(float* valores, int tamanho) {
  float copia[AMOSTRAS_MEDIANA];
  for (int i = 0; i < tamanho; i++) copia[i] = valores[i];

  for (int i = 1; i < tamanho; i++) {
    float chave = copia[i];
    int j = i - 1;
    while (j >= 0 && copia[j] > chave) {
      copia[j + 1] = copia[j];
      j--;
    }
    copia[j + 1] = chave;
  }
  return copia[tamanho / 2];
}

float aplicarEMA(float anterior, float atual, float alpha) {
  return (alpha * atual) + ((1.0f - alpha) * anterior);
}

void reiniciarFiltros() {
  filtroOpticoIniciado = false;
  filtroAnalogicoIniciado = false;
}

void desligarPulsoPorTempo(void*) {
  portENTER_CRITICAL(&mutexPulso);
  gpio_set_level(static_cast<gpio_num_t>(PINO_MOSFET), 0);
  pulsoExpirou = true;
  portEXIT_CRITICAL(&mutexPulso);
}

bool iniciarPulso() {
  portENTER_CRITICAL(&mutexPulso);
  pulsoExpirou = false;
  portEXIT_CRITICAL(&mutexPulso);
  if (!cortePulso || esp_timer_start_once(cortePulso, CORTE_PULSO_US) != ESP_OK) return false;
  portENTER_CRITICAL(&mutexPulso);
  const bool permitido = !pulsoExpirou;
  if (permitido) gpio_set_level(static_cast<gpio_num_t>(PINO_MOSFET), 1);
  portEXIT_CRITICAL(&mutexPulso);
  return permitido;
}

bool desligarPulso() {
  portENTER_CRITICAL(&mutexPulso);
  gpio_set_level(static_cast<gpio_num_t>(PINO_MOSFET), 0);
  const bool expirou = pulsoExpirou;
  portEXIT_CRITICAL(&mutexPulso);
  if (cortePulso) esp_timer_stop(cortePulso);
  return !expirou;
}

bool lerADS(float& valor, bool comPulso = false) {
  ads.startADCReading(ADS1X15_REG_CONFIG_MUX_SINGLE_0, false);
  const uint32_t inicio = micros();
  bool pronto = false;
  do {
    pronto = ads.conversionComplete();
  } while (!pronto && micros() - inicio < TIMEOUT_CONVERSAO_US);
  const bool pulsoValido = !comPulso || desligarPulso();
  if (!pronto || !pulsoValido) return false;
  valor = ads.computeVolts(ads.getLastConversionResults());
  return dispositivoI2CPresente(ADDR_ADS1115);
}

// =========================================================================
// GERENCIAMENTO DE MODULOS (AUTO-CHECK + ECONOMIA DE ENERGIA)
// =========================================================================
void configurarMaxStandby() {
  maxSensor.setPulseAmplitudeRed(0x00);            // RED desligado p/ poupar energia
  maxSensor.setPulseAmplitudeIR(MAX_LED_STANDBY);  // IR minimo so p/ proximidade
  maxSensor.setPulseAmplitudeGreen(0x00);
}

void configurarMaxAtivo() {
  maxSensor.setPulseAmplitudeRed(MAX_LED_ATIVO);
  maxSensor.setPulseAmplitudeIR(MAX_LED_ATIVO);
  maxSensor.setPulseAmplitudeGreen(0x00);
}

void aguardarNivelMax() {
  maxSensor.clearFIFO();
  while (maxSensor.available()) maxSensor.nextSample();
  ultimaMudancaLedMax = millis();
  maxEstabilizando = true;
  leituraMaxNova = false;
}

void limparMax() {
  dados.dedoDetectado = false;
  dados.irBruto = dados.redBruto = 0;
  dados.irFiltrado = dados.redFiltrado = NAN;
  leituraMaxNova = false;
  debounceEntradaDedo = debounceSaidaDedo = 0;
  reiniciarFiltros();
}

void verificarConexaoModulos() {
  // 1. MAX30105
  if (!hw.maxOnline && dispositivoI2CPresente(ADDR_MAX30105)) {
    if (maxSensor.begin(Wire, I2C_SPEED_STANDARD)) {
      maxSensor.setup(MAX_LED_STANDBY, 4, 2, 100, 411, 4096);
      configurarMaxStandby();
      hw.maxOnline = true;
      ultimoMaxValido = millis();
      aguardarNivelMax();
      Serial.println(">>> [INIT] MAX30105 (0x57) conectado em modo STANDBY.");
    }
  } else if (hw.maxOnline && !dispositivoI2CPresente(ADDR_MAX30105)) {
    hw.maxOnline = false;
    limparMax();
  }

  // 2. ADS1115
  if (!hw.adsOnline && dispositivoI2CPresente(ADDR_ADS1115)) {
    ads.setGain(GAIN_ONE);
    ads.setDataRate(RATE_ADS1115_860SPS);
    if (ads.begin(ADDR_ADS1115)) {
      hw.adsOnline = true;
      Serial.println(">>> [INIT] ADS1115 (0x48) conectado (860 SPS).");
    }
  } else if (hw.adsOnline && !dispositivoI2CPresente(ADDR_ADS1115)) {
    hw.adsOnline = false;
    digitalWrite(PINO_MOSFET, LOW);
  }

  // 3. LCD 16x2
  if (!hw.lcdOnline) {
    uint8_t addr = 0;
    if (dispositivoI2CPresente(ADDR_LCD_1)) addr = ADDR_LCD_1;
    else if (dispositivoI2CPresente(ADDR_LCD_2)) addr = ADDR_LCD_2;

    if (addr != 0) {
      if (lcd != nullptr) delete lcd;
      enderecoLCD = addr;
      lcd = new LiquidCrystal_I2C(enderecoLCD, 16, 2);
      lcd->init();
      lcd->backlight();
      hw.lcdOnline = true;
      lcdPrecisaRedesenhar = true;
      Serial.printf(">>> [INIT] LCD conectado em 0x%02X.\n", enderecoLCD);
    }
  } else if (!dispositivoI2CPresente(enderecoLCD)) {
    hw.lcdOnline = false;
  }
}

// =========================================================================
// LEITURA + FILTRAGEM + DIAGNOSTICO DO MAX30105
// =========================================================================
void processarMAX30105() {
  leituraMaxNova = false;
  if (!hw.maxOnline) {
    hw.maxStatus = "OFFLINE";
    limparMax();
    return;
  }

  const uint32_t agora = millis();
  if (maxEstabilizando) {
    if (agora - ultimaMudancaLedMax < 80) return;
    maxEstabilizando = false;
  }
  if (maxSensor.check() > 0) {
    // No anel da SparkFun 1.1.x, nextSample leva tail ate head.
    // O ultimo par fica nesse slot mesmo quando o contador da fila volta a zero.
    while (maxSensor.available()) maxSensor.nextSample();
    dados.irBruto  = maxSensor.getFIFOIR();
    dados.redBruto = maxSensor.getFIFORed();
    leituraMaxNova = true;
  }
  if (!leituraMaxNova) {
    if (agora - ultimoMaxValido >= 1500) {
      hw.maxStatus = "ERRO_SEM_AMOSTRA";
      hw.maxOnline = false;
      limparMax();
    }
    return;
  }
  ultimoMaxValido = agora;

  // Verifica leitura travada em zero (falha interna/barramento)
  if (dados.irBruto == 0 && dados.redBruto == 0) {
    hw.maxStatus = "ERRO_LEITURA_ZERO";
    hw.maxOnline = false;
    limparMax();
    return;
  }

  // Os limiares operam com amplitudes de LED diferentes.
  if (dados.irBruto >= MAX_VALOR_SATURACAO || dados.redBruto >= MAX_VALOR_SATURACAO) {
    hw.maxStatus = "ERRO_SATURADO";
    dados.irFiltrado = dados.redFiltrado = NAN;
    filtroOpticoIniciado = false;
    return;
  }
  if (!dados.dedoDetectado) {
    if (dados.irBruto >= MAX_IR_LIMIAR_ENTRADA) {
      debounceEntradaDedo++;
      if (debounceEntradaDedo >= 2) {
        dados.dedoDetectado = true;
        debounceEntradaDedo = 0;
        debounceSaidaDedo   = 0;
        reiniciarFiltros();
        configurarMaxAtivo();
        aguardarNivelMax();
        hw.maxStatus = "ESTABILIZANDO_LED";
        Serial.println(">>> [MAX30105] Dedo detectado.");
        return;
      }
    } else {
      debounceEntradaDedo = 0;
    }
  } else {
    if (dados.irBruto < MAX_IR_LIMIAR_SAIDA) {
      debounceSaidaDedo++;
      if (debounceSaidaDedo >= 3) {
        dados.dedoDetectado = false;
        debounceSaidaDedo   = 0;
        configurarMaxStandby();
        aguardarNivelMax();
        reiniciarFiltros();
        digitalWrite(PINO_MOSFET, LOW);
        Serial.println(">>> [MAX30105] Dedo removido. Retornando ao STANDBY.");
      }
    } else {
      debounceSaidaDedo = 0;
    }
  }

  // Avaliacao de integridade e filtro EMA
  if (dados.dedoDetectado) {
    hw.maxStatus = "OK_LENDO";
    if (!filtroOpticoIniciado) {
      dados.irFiltrado  = static_cast<float>(dados.irBruto);
      dados.redFiltrado = static_cast<float>(dados.redBruto);
      filtroOpticoIniciado = true;
    } else {
      dados.irFiltrado  = aplicarEMA(dados.irFiltrado, static_cast<float>(dados.irBruto), EMA_ALPHA_OPTICO);
      dados.redFiltrado = aplicarEMA(dados.redFiltrado, static_cast<float>(dados.redBruto), EMA_ALPHA_OPTICO);
    }
  } else {
    hw.maxStatus = "STANDBY_SEM_DEDO";
    dados.irFiltrado  = NAN;
    dados.redFiltrado = NAN;
  }
}

// =========================================================================
// LEITURA + FILTRAGEM + DIAGNOSTICO DO ADS1115 / MCP6002 / BPW34 / MOSFET
// =========================================================================
void limparADS(const char* status) {
  hw.adsStatus    = status;
  hw.mcpStatus    = "INDISPONIVEL";
  hw.mosfetStatus = "INDISPONIVEL";
  dados.mcpBaseV = dados.mcpBaseFiltradoV = dados.mcpJitterV = NAN;
  dados.ledOnV = dados.delta940Mv = dados.delta940FiltradoMv = NAN;
  leituraAnalogicaNova = ledLido = filtroAnalogicoIniciado = false;
  desligarPulso();
}

void processarCanal940nm(bool dispararLed) {
  leituraAnalogicaNova = false;
  ledLido = false;
  if (!hw.adsOnline) {
    limparADS("OFFLINE");
    return;
  }

  hw.adsStatus = "OK";

  float amostrasOff[AMOSTRAS_MEDIANA];
  float amostrasOn[AMOSTRAS_MEDIANA];
  float amostrasDelta[AMOSTRAS_MEDIANA];

  float minOff = INFINITY;
  float maxOff = -INFINITY;

  for (int i = 0; i < AMOSTRAS_MEDIANA; i++) {
    digitalWrite(PINO_MOSFET, LOW);
    delay(LED_OFF_MS);
    float off1;
    if (!lerADS(off1)) {
      hw.adsOnline = false;
      limparADS("ERRO_LEITURA");
      return;
    }

    if (dispararLed) {
      if (!iniciarPulso()) {
        limparADS("ERRO_TEMPORIZADOR");
        return;
      }
      delay(LED_ON_MS);
      float on1;
      if (!lerADS(on1, true)) {
        hw.adsOnline = false;
        limparADS("ERRO_PULSO_OU_CONVERSAO");
        return;
      }
      delay(LED_OFF_MS);
      float off2;
      if (!lerADS(off2)) {
        hw.adsOnline = false;
        limparADS("ERRO_LEITURA");
        return;
      }

      float baseCiclo = (off1 + off2) * 0.5f;
      amostrasOff[i]   = baseCiclo;
      amostrasOn[i]    = on1;
      amostrasDelta[i] = (on1 - baseCiclo) * 1000.0f;

      if (baseCiclo < minOff) minOff = baseCiclo;
      if (baseCiclo > maxOff) maxOff = baseCiclo;
    } else {
      amostrasOff[i]   = off1;
      amostrasOn[i]    = off1;
      amostrasDelta[i] = 0.0f;

      if (off1 < minOff) minOff = off1;
      if (off1 > maxOff) maxOff = off1;
    }
  }

  digitalWrite(PINO_MOSFET, LOW);

  // Filtro de Mediana (remove spikes) + Medicao de Jitter (pega fio/trilha flutuando)
  dados.mcpBaseV   = calcularMediana(amostrasOff, AMOSTRAS_MEDIANA);
  dados.ledOnV     = calcularMediana(amostrasOn, AMOSTRAS_MEDIANA);
  dados.delta940Mv = calcularMediana(amostrasDelta, AMOSTRAS_MEDIANA);
  dados.mcpJitterV = maxOff - minOff;
  leituraAnalogicaNova = true;
  ledLido = dispararLed;

  // Mantem o filtro do pulso separado das leituras de luz ambiente.
  if (dispararLed && !filtroAnalogicoIniciado) {
    dados.mcpBaseFiltradoV   = dados.mcpBaseV;
    dados.delta940FiltradoMv = dados.delta940Mv;
    filtroAnalogicoIniciado = true;
  } else if (dispararLed) {
    dados.mcpBaseFiltradoV   = aplicarEMA(dados.mcpBaseFiltradoV, dados.mcpBaseV, EMA_ALPHA_TENSAO);
    dados.delta940FiltradoMv = aplicarEMA(dados.delta940FiltradoMv, dados.delta940Mv, EMA_ALPHA_OPTICO);
  }

  // Diagnostico eletrico do MCP6002 + BPW34
  if (dados.mcpBaseV < MCP_TENSAO_MIN_CRITICA) {
    hw.mcpStatus = "ERRO_TENSAO_BAIXA_OU_FLUTUANDO";
  } else if (dados.mcpBaseV >= MCP_TENSAO_SATURADA) {
    hw.mcpStatus = "ERRO_SATURADO";
  } else if (dados.mcpJitterV > MCP_JITTER_MAX_V) {
    hw.mcpStatus = "ERRO_RUIDO_ALTO";
  } else if (dados.mcpBaseV < MCP_TENSAO_REF_MIN || dados.mcpBaseV > MCP_TENSAO_REF_MAX) {
    hw.mcpStatus = "ALERTA_REF_FORA_1V65";
  } else {
    hw.mcpStatus = "OK";
  }

  // Diagnostico eletrico/optico do MOSFET + LED 940nm
  if (!dispararLed) {
    hw.mosfetStatus = "STANDBY";
  } else if (dados.ledOnV >= LED940_TENSAO_SAT_V) {
    hw.mosfetStatus = "ERRO_SATURADO";
  } else if (dados.delta940Mv <= LED940_DELTA_INVERT_MV) {
    hw.mosfetStatus = "ERRO_BPW34_INVERTIDO";
  } else if (dados.delta940Mv < LED940_DELTA_MIN_OK_MV) {
    hw.mosfetStatus = "ERRO_SEM_RESPOSTA_LED";
  } else {
    hw.mosfetStatus = "OK";
  }
}

void avaliarSaudeGeral() {
  hw.lcdStatus = hw.lcdOnline ? "OK" : "OFFLINE";

  bool falhaCritica =
      !hw.maxOnline ||
      !hw.adsOnline ||
      strncmp(hw.adsStatus, "ERRO", 4) == 0 ||
      strncmp(hw.maxStatus, "ERRO", 4) == 0 ||
      strncmp(hw.mcpStatus, "ERRO", 4) == 0 ||
      strncmp(hw.mosfetStatus, "ERRO", 4) == 0;

  bool alerta =
      !hw.lcdOnline ||
      strncmp(hw.mcpStatus, "ALERTA", 6) == 0;

  if (falhaCritica)      hw.saudeGeral = "FALHA";
  else if (alerta)       hw.saudeGeral = "ALERTA";
  else                   hw.saudeGeral = "OK";
}

// =========================================================================
// WI-FI E ENVIO JSON PARA O SITE DO MATHEUS
// =========================================================================
void gerenciarWiFi() {
  if (!HABILITAR_WIFI) {
    hw.wifiOnline = false;
    return;
  }

  if (WiFi.status() == WL_CONNECTED) {
    if (!hw.wifiOnline) {
      hw.wifiOnline = true;
      Serial.printf(">>> [WIFI] Conectado! IP: %s | RSSI: %d dBm\n",
                    WiFi.localIP().toString().c_str(), WiFi.RSSI());
    }
    return;
  }

  hw.wifiOnline = false;
  if (!glicsense::capture().quiet() && millis() - ultimaTentativaWifi >= INTERVALO_RECONEXAO_WIFI) {
    ultimaTentativaWifi = millis();
    Serial.println(">>> [WIFI] Tentando conectar...");
    WiFi.begin(WIFI_SSID, WIFI_PASS);
  }
}

int ultimoRssi = 0;

glicsense::Snapshot snapshotAtual(uint32_t agora) {
  glicsense::Signals sinais;
  if (hw.maxOnline && !maxEstabilizando && strcmp(hw.maxStatus, "ERRO_SATURADO") != 0) {
    sinais.ir = dados.irBruto;
    if (dados.dedoDetectado) sinais.red = dados.redBruto;
    sinais.irEma = dados.irFiltrado;
    sinais.redEma = dados.redFiltrado;
  }
  if (hw.adsOnline) {
    sinais.baseV = ledLido ? dados.mcpBaseFiltradoV : dados.mcpBaseV;
    sinais.jitterMv = dados.mcpJitterV * 1000.0f;
    if (ledLido) {
      sinais.onV = dados.ledOnV;
      sinais.deltaMv = dados.delta940FiltradoMv;
    }
  }
  return { sinais, hw.maxStatus, hw.adsStatus, hw.mcpStatus, hw.mosfetStatus, hw.lcdStatus,
    hw.saudeGeral, dados.dedoDetectado, hw.wifiOnline, modoTesteBancada, ultimoRssi, agora };
}

glicsense::FingerReading estadoDedo() {
  const bool sensores = hw.maxOnline && hw.adsOnline && cortePulso && strncmp(hw.adsStatus, "ERRO", 4) != 0;
  const bool presencaRecente = leituraMaxNova && (!dados.dedoDetectado || dados.irBruto >= MAX_IR_LIMIAR_SAIDA);
  return { dados.dedoDetectado, sensores, sensores && strcmp(hw.saudeGeral, "FALHA") == 0, presencaRecente };
}

// =========================================================================
// INTERFACE LOCAL: DISPLAY LCD E MONITOR SERIAL
// =========================================================================
void atualizarLCD() {
  if (!hw.lcdOnline || lcd == nullptr) return;

  char linha0[17];
  char linha1[17];

  if (glicsense::integrationEnabled() && !modoTesteBancada) {
    glicsense::formatCollectionDisplay(millis(), snapshotAtual(millis()), linha0, linha1);
  } else if (strcmp(hw.saudeGeral, "FALHA") == 0) {
    snprintf(linha0, sizeof(linha0), "FALHA HARDWARE! ");
    if (!hw.maxOnline)                        snprintf(linha1, sizeof(linha1), "MAX30105 OFFLINE");
    else if (!hw.adsOnline)                   snprintf(linha1, sizeof(linha1), "ADS1115 OFFLINE ");
    else if (strncmp(hw.mcpStatus, "ERRO", 4) == 0)
                                              snprintf(linha1, sizeof(linha1), "MCP:%-12.12s", hw.mcpStatus + 5);
    else                                      snprintf(linha1, sizeof(linha1), "940:%-12.12s", hw.mosfetStatus + 5);
  } else if (dados.dedoDetectado || modoTesteBancada) {
    snprintf(linha0, sizeof(linha0), "IR:%-7lu W:%s", (unsigned long)dados.irBruto, hw.wifiOnline ? "OK" : "--");
    if (ledLido) snprintf(linha1, sizeof(linha1), "B:%.2fV d:%+.0fmV", dados.mcpBaseFiltradoV, dados.delta940FiltradoMv);
    else snprintf(linha1, sizeof(linha1), "B:%.2fV LED OFF", dados.mcpBaseV);
  } else {
    snprintf(linha0, sizeof(linha0), "COLOQUE O DEDO  ");
    snprintf(linha1, sizeof(linha1), "B:%.2fV  W:%s", dados.mcpBaseV, hw.wifiOnline ? "OK" : "--");
  }

  static char anteriores[2][17] = {};
  const char* linhas[] = { linha0, linha1 };
  for (uint8_t linha = 0; linha < 2; ++linha) {
    char preenchida[17];
    snprintf(preenchida, sizeof(preenchida), "%-16.16s", linhas[linha]);
    if (lcdPrecisaRedesenhar || strcmp(anteriores[linha], preenchida) != 0) {
      lcd->setCursor(0, linha);
      lcd->print(preenchida);
      memcpy(anteriores[linha], preenchida, sizeof(preenchida));
    }
  }
  lcdPrecisaRedesenhar = false;
}

void imprimirPainelSerial() {
  Serial.printf(
    "[%s] MAX:%s (IR=%lu->%.0f RED=%lu->%.0f) | MCP:%s (Base=%.3fV Jit=%.0fmV) | 940nm:%s (dV=%+.1fmV) | LCD:%s | WiFi:%s\n",
    hw.saudeGeral,
    hw.maxStatus,
    (unsigned long)dados.irBruto, dados.irFiltrado,
    (unsigned long)dados.redBruto, dados.redFiltrado,
    hw.mcpStatus, dados.mcpBaseFiltradoV, dados.mcpJitterV * 1000.0f,
    hw.mosfetStatus, dados.delta940FiltradoMv,
    hw.lcdStatus,
    hw.wifiOnline ? "OK" : "OFF"
  );
}

void lerComandosSerial() {
  while (Serial.available() > 0) {
    char cmd = Serial.read();
    if (cmd == 't' || cmd == 'T') {
      if (!HABILITAR_TESTE_BANCADA || glicsense::capture().phase() != Phase::Idle || glicsense::networkBusy()) {
        Serial.println(">>> [CMD] Bancada indisponivel com esta configuracao ou tentativa.");
        continue;
      }
      modoTesteBancada = !modoTesteBancada;
      reiniciarFiltros();
      Serial.printf(">>> [CMD] Teste de bancada (pulso 940nm sem dedo): %s\n",
                    modoTesteBancada ? "ATIVADO" : "DESATIVADO");
    }
  }
}

// =========================================================================
// SETUP E LOOP PRINCIPAL
// =========================================================================
void setup() {
  pinMode(PINO_MOSFET, OUTPUT);
  digitalWrite(PINO_MOSFET, LOW);
  Serial.begin(115200);
  esp_timer_create_args_t args{};
  args.callback = desligarPulsoPorTempo;
  args.name = "corte_led940";
  if (esp_timer_create(&args, &cortePulso) != ESP_OK) {
    cortePulso = nullptr;
    Serial.println(">>> [LED] Temporizador indisponivel. Pulso desabilitado.");
  }

  Wire.begin(PINO_SDA, PINO_SCL);
  Wire.setClock(100000);
  Wire.setTimeOut(50);

  if (HABILITAR_WIFI) {
    WiFi.mode(WIFI_STA);
    WiFi.begin(WIFI_SSID, WIFI_PASS);
    ultimaTentativaWifi = millis();
  }
  glicsense::startIntegration();

  Serial.println("\n======================================================================");
  Serial.println("  SISTEMA PPG PCB - DIAGNOSTICO, FILTRAGEM E TELEMETRIA WI-FI");
  Serial.printf("  Firmware: %s\n", FIRMWARE_VERSION);
  Serial.println("  Comando Serial: [t] Liga/Desliga teste do LED 940nm sem dedo");
  Serial.println("======================================================================");
}

void loop() {
  static uint32_t ultimoMax = 0;
  static uint32_t ultimoAnalogico = 0;
  static uint32_t ultimoPulso = 0;
  static uint32_t ultimoPainel = 0;
  static uint32_t ultimoLCD = 0;
  static bool jaPulsou = false;
  static bool primeiraLeitura = true;
  static Phase faseAnterior = Phase::Idle;

  lerComandosSerial();
  uint32_t agora = millis();
  const auto& coleta = glicsense::capture();
  if (coleta.phase() == Phase::WaitingFinger && faseAnterior != Phase::WaitingFinger) reiniciarFiltros();
  faseAnterior = coleta.phase();
  const bool podeUsarCadencia = !jaPulsou || agora - ultimoPulso >= INTERVALO_DIAGNOSTICO_MS;
  const bool precisaMax = coleta.sampleDue(agora) && podeUsarCadencia;
  if (primeiraLeitura || precisaMax || agora - ultimoMax >= INTERVALO_MAX_MS) {
    ultimoMax = agora;
    gerenciarWiFi();
    if (hw.wifiOnline) ultimoRssi = WiFi.RSSI();
    verificarConexaoModulos();
    processarMAX30105();
    if (!hw.adsOnline) limparADS("OFFLINE");
  }
  avaliarSaudeGeral();
  agora = millis();
  glicsense::observeCapture(agora, estadoDedo(), snapshotAtual(agora));

  const bool coletando = coleta.phase() == Phase::Collecting && coleta.quiet();
  const bool amostraDeColeta = coleta.sampleDue(agora) && podeUsarCadencia;
  const bool diagnostico = !coletando && (primeiraLeitura || agora - ultimoAnalogico >= INTERVALO_DIAGNOSTICO_MS);
  if (amostraDeColeta || diagnostico) {
    ultimoAnalogico = agora;
    const bool dedoAtivo = dados.dedoDetectado && leituraMaxNova && dados.irBruto >= MAX_IR_LIMIAR_SAIDA;
    const bool pulso = hw.maxOnline && hw.adsOnline && cortePulso && !glicsense::networkBusy() &&
      strcmp(hw.saudeGeral, "FALHA") != 0 && podeUsarCadencia &&
      (modoTesteBancada || (coleta.quiet() && dedoAtivo));
    if (pulso) {
      jaPulsou = true;
      ultimoPulso = agora;
    }
    processarCanal940nm(pulso);
    avaliarSaudeGeral();
    const auto snapshot = snapshotAtual(millis());
    if (amostraDeColeta) {
      const bool valida = dedoAtivo && leituraAnalogicaNova && ledLido && strcmp(hw.saudeGeral, "FALHA") != 0;
      glicsense::storeSample(agora, snapshot, valida);
    }
    glicsense::observeCapture(millis(), estadoDedo(), snapshot);
  }
  primeiraLeitura = false;

  agora = millis();
  if (agora - ultimoLCD >= 200) {
    ultimoLCD = agora;
    atualizarLCD();
  }
  if (agora - ultimoPainel >= 1000) {
    ultimoPainel = agora;
    imprimirPainelSerial();
  }
  glicsense::serviceIntegration(agora, snapshotAtual(agora));
  delay(1);
}
